//! Characters whose chats a save keeps in blocks of their own. The character
//! block lists its chat IDs where its chats would be, and a chat block names its
//! character; either can come first. A chat whose place is known is staged as
//! its block is read. The other chats wait in a temporary file with the character
//! records, whose chat counts are known only after the last block.
use super::*;
use std::collections::VecDeque;
use std::ops::Range;

const LIST_MARKER: &str = "__risuSplitChats";
const CHAT_BLOCK_PREFIX: &str = "chat-";

pub(super) fn is_split(character: &Value) -> bool {
    character.get("chats").is_some_and(|chats| chats.get(LIST_MARKER).is_some())
}

fn chat_block_name(character_id: &str, chat_id: &str) -> String {
    format!("{CHAT_BLOCK_PREFIX}{character_id}-{chat_id}")
}

/// The restore a chat or record is staged for.
#[derive(Clone, Copy)]
pub(super) struct Staging<'a> {
    pub(super) staging_id: &'a str,
    pub(super) limits: RestoreLimits,
    pub(super) spool_directory: &'a Path,
    pub(super) job: &'a dyn RestoreControl,
    pub(super) sink: &'a dyn ReplacementSink,
}

/// A character whose own chats are staged and whose record is not.
pub(super) struct HeldCharacter {
    pub(super) name: String,
    pub(super) detail: Value,
    pub(super) conversation_count: i64,
    /// The chat IDs of a character that lists them, in order.
    pub(super) listed_chats: Option<Vec<String>>,
    /// The chat IDs of a stub whose cold payload took its place.
    pub(super) replaced_chats: Vec<String>,
    pub(super) seen_chat_ids: HashSet<String>,
    pub(super) origin: pocket_features::Origin,
}

struct Character {
    id: String,
    index: u64,
    name: String,
    detail: Range<u64>,
    conversation_count: i64,
    lists_chats: bool,
    /// Places in the chat list no chat has taken yet.
    places: HashMap<String, VecDeque<i64>>,
    replaced_chats: HashSet<String>,
    unlisted: Vec<Chat>,
    seen_chat_ids: RefCell<HashSet<String>>,
    origin: pocket_features::Origin,
}

struct Chat {
    id: String,
    /// Which `chat` member of the block holds the chat: the last one.
    occurrence: u64,
    body: Range<u64>,
}

#[derive(Default)]
pub(super) struct SplitChats {
    spool: Option<File>,
    end: u64,
    holding: bool,
    characters: Vec<Character>,
    by_id: HashMap<String, usize>,
    /// Chats read before their character, by character ID.
    waiting: HashMap<String, Vec<Chat>>,
}

impl SplitChats {
    /// Characters are held from the first sign of a split save, so a chat its
    /// character does not list can still be added and the characters keep their order.
    pub(super) fn holds_characters(&self) -> bool {
        self.holding
    }

    pub(super) fn expect_from(&mut self, directory: &HashSet<String>) {
        self.holding |= directory.iter().any(|name| name.starts_with(CHAT_BLOCK_PREFIX));
    }

    pub(super) fn hold(&mut self, id: String, index: u64, character: HeldCharacter, staging: &Staging<'_>) -> Result<(), NativeJobError> {
        self.holding = true;
        let detail = self.append(staging, |output| serde_json::to_writer(output, &character.detail).map_err(|error| store_error(StoreError::from(error))))?;
        let lists_chats = character.listed_chats.is_some();
        let mut conversation_count = character.conversation_count;
        let mut places = HashMap::<String, VecDeque<i64>>::new();
        for chat_id in character.listed_chats.unwrap_or_default() {
            places.entry(chat_id).or_default().push_back(conversation_count);
            conversation_count += 1;
        }
        let position = self.characters.len();
        self.characters.push(Character {
            id: id.clone(),
            index,
            name: character.name,
            detail,
            conversation_count,
            lists_chats,
            places,
            replaced_chats: character.replaced_chats.into_iter().collect(),
            unlisted: Vec::new(),
            seen_chat_ids: RefCell::new(character.seen_chat_ids),
            origin: character.origin,
        });
        for chat in self.waiting.remove(&id).unwrap_or_default() {
            self.place(position, chat, staging)?;
        }
        self.by_id.insert(id, position);
        Ok(())
    }

    /// Reads one chat block; false when it does not hold a chat.
    pub(super) fn read_chat<R: Read>(
        &mut self,
        reader: &mut TrackedReader<'_, R>,
        name: &str,
        compression: u8,
        encoded_length: u64,
        excluded: &HashSet<String>,
        staging: &Staging<'_>,
    ) -> Result<bool, NativeJobError> {
        let body = self.append(staging, |output| copy_block(reader, name, compression, encoded_length, staging.limits, staging.job, output))?;
        let start = body.start;
        let record_bytes = RecordBudget::new(staging.limits.max_record_bytes);
        let block = {
            let mut deserializer = deserializer(self.spool.as_mut(), &body, name, &record_bytes, staging)?;
            deserializer.deserialize_any(ChatBlockVisitor(&record_bytes))
                .and_then(|block| deserializer.end().map(|()| block))
                .map_err(|error| json_error(name, 0, error, staging.job))?
        };
        let Some(block) = block else {
            self.end = start;
            return Ok(false);
        };
        self.holding = true;
        let chat = Chat { id: block.chat_id, occurrence: block.occurrence, body };
        let kept = if excluded.contains(&block.character_id) {
            false
        } else if let Some(&position) = self.by_id.get(&block.character_id) {
            self.place(position, chat, staging)?
        } else {
            self.waiting.entry(block.character_id).or_default().push(chat);
            true
        };
        if !kept {
            self.end = start;
        }
        Ok(true)
    }

    /// Stages what was left waiting and returns the block names of the listed
    /// chats the save does not hold.
    pub(super) fn finish(
        mut self,
        excluded: &HashSet<String>,
        staging: &Staging<'_>,
        progress: &mut dyn FnMut(u64, u64) -> Result<(), NativeJobError>,
    ) -> Result<Vec<String>, NativeJobError> {
        let mut missing = Vec::new();
        let mut omitted = 0u64;
        let total = self.characters.len();
        for position in 0..total {
            if staging.job.is_cancel_requested() {
                return Err(cancelled("restore cancelled while staging characters"));
            }
            progress(position as u64, total as u64)?;
            let character = &mut self.characters[position];
            let unlisted = std::mem::take(&mut character.unlisted);
            let mut places: Vec<(i64, String)> = std::mem::take(&mut character.places)
                .into_iter()
                .flat_map(|(id, places)| places.into_iter().map(move |place| (place, id.clone())))
                .collect();
            places.sort_unstable();
            for (place, id) in places {
                let record_bytes = RecordBudget::new(staging.limits.max_record_bytes);
                character.stage(place, None, &record_bytes, staging, |seed| seed.deserialize(missing_chat(&id)).map(|_| ()))?;
                missing.push(chat_block_name(&character.id, &id));
            }
            for chat in unlisted {
                let character = &mut self.characters[position];
                if character.seen_chat_ids.get_mut().contains(&chat.id) {
                    omitted += 1;
                    continue;
                }
                let place = character.conversation_count;
                character.conversation_count += 1;
                self.stage(position, &chat, place, staging)?;
            }
            let character = &self.characters[position];
            let record_bytes = RecordBudget::new(staging.limits.max_record_bytes);
            let mut deserializer = deserializer(self.spool.as_mut(), &character.detail, &character.id, &record_bytes, staging)?;
            let mut detail = Value::deserialize(&mut deserializer).map_err(|error| json_error(&character.id, 0, error, staging.job))?;
            let count = character.conversation_count;
            // RisuAI opens the first chat of a split character whose stored page has no chat.
            if character.lists_chats && count > 0 {
                let page = detail.get("chatPage").and_then(Value::as_f64);
                if !page.is_some_and(|page| page.fract() == 0.0 && page >= 0.0 && page < count as f64) {
                    detail["chatPage"] = Value::from(0);
                }
            }
            staging.sink.put_character_detail(staging.staging_id, &detail, count).map_err(store_error)?;
        }
        omitted += self.waiting.iter()
            .filter(|(character_id, _)| !excluded.contains(*character_id))
            .map(|(_, chats)| chats.len() as u64)
            .sum::<u64>();
        if omitted != 0 {
            staging.job.record_restore_omission("data", omitted).map_err(|error| job_error(staging.job, error))?;
        }
        Ok(missing)
    }

    /// Stages a chat its character lists; true when it waits for the end instead.
    fn place(&mut self, position: usize, chat: Chat, staging: &Staging<'_>) -> Result<bool, NativeJobError> {
        let character = &mut self.characters[position];
        if character.replaced_chats.contains(&chat.id) {
            return Ok(false);
        }
        let Some(place) = character.places.get_mut(&chat.id).and_then(VecDeque::pop_front) else {
            character.unlisted.push(chat);
            return Ok(true);
        };
        self.stage(position, &chat, place, staging)?;
        Ok(false)
    }

    fn stage(&mut self, position: usize, chat: &Chat, place: i64, staging: &Staging<'_>) -> Result<(), NativeJobError> {
        let record_bytes = RecordBudget::new(staging.limits.max_record_bytes);
        let mut deserializer = deserializer(self.spool.as_mut(), &chat.body, &chat.id, &record_bytes, staging)?;
        self.characters[position].stage(place, Some(&chat.id), &record_bytes, staging, |seed| {
            deserializer.deserialize_map(StoredChatVisitor { seed, occurrence: chat.occurrence })?;
            deserializer.end()
        })
    }

    fn append(&mut self, staging: &Staging<'_>, write: impl FnOnce(&mut dyn Write) -> Result<(), NativeJobError>) -> Result<Range<u64>, NativeJobError> {
        let spool = match &mut self.spool {
            Some(spool) => spool,
            spool => spool.insert(tempfile::tempfile_in(staging.spool_directory).map_err(spool_error)?),
        };
        let start = self.end;
        spool.seek(io::SeekFrom::Start(start)).map_err(spool_error)?;
        let mut output = io::BufWriter::with_capacity(READ_CHUNK_BYTES, spool);
        write(&mut output)?;
        self.end = output.stream_position().map_err(spool_error)?;
        output.flush().map_err(spool_error)?;
        Ok(start..self.end)
    }
}

type SpoolReader<'a> = RecordLimitReader<'a, BufReader<DecodedLimitReader<'a, io::Take<&'a mut File>>>>;

/// Reads a spooled value, whose size was checked before it was written.
fn deserializer<'a>(spool: Option<&'a mut File>, body: &Range<u64>, name: &'a str, record_bytes: &'a RecordBudget, staging: &Staging<'a>) -> Result<serde_json::Deserializer<serde_json::de::IoRead<SpoolReader<'a>>>, NativeJobError> {
    let spool = spool.ok_or_else(|| store_error(StoreError::Store { message: "chat spool is unavailable".to_owned() }))?;
    spool.seek(io::SeekFrom::Start(body.start)).map_err(spool_error)?;
    let reader = DecodedLimitReader::new(spool.take(body.end - body.start), u64::MAX, staging.job, name);
    Ok(serde_json::Deserializer::from_reader(RecordLimitReader { inner: BufReader::with_capacity(READ_CHUNK_BYTES, reader), bytes: record_bytes }))
}

impl Character {
    fn stage(
        &self,
        place: i64,
        default_id: Option<&str>,
        record_bytes: &RecordBudget,
        staging: &Staging<'_>,
        read: impl FnOnce(ConversationSeed<'_>) -> Result<(), serde_json::Error>,
    ) -> Result<(), NativeJobError> {
        let staging_error = RefCell::new(None);
        let staged = read(ConversationSeed {
            limits: staging.limits,
            record_bytes,
            character_name: &self.name,
            spool_directory: staging.spool_directory,
            seen_ids: &self.seen_chat_ids,
            default_id,
            staging_id: staging.staging_id,
            character_id: &self.id,
            configured_index: place,
            fallback: format!("character:{}:chat:{place}", self.index),
            job: staging.job,
            sink: staging.sink,
            staging_error: &staging_error,
            origin: self.origin,
        });
        staged.map_err(|error| match staging_error.take() {
            Some(error) => store_error(error),
            None => json_error(&self.id, 0, error, staging.job),
        })
    }
}

fn spool_error(error: io::Error) -> NativeJobError {
    store_error(StoreError::from(error))
}

/// The chat RisuAI shows for a listed chat the save does not hold.
fn missing_chat(id: &str) -> Value {
    serde_json::json!({
        "id": id,
        "name": "Chat (failed to load)",
        "note": "",
        "localLore": [],
        "message": [{
            "time": crate::persistent_store::device_store::now_ms().unwrap_or_default(),
            "data": format!("[Chat data could not be loaded. Chat ID: {id}. It may still be recoverable from a backup.]"),
            "role": "char"
        }]
    })
}

/// Reads a character's `chats`: the IDs when the chats are in blocks of their
/// own, and nothing otherwise.
pub(super) struct ListedChatsSeed<'a>(pub(super) &'a RecordBudget);

impl<'de> DeserializeSeed<'de> for ListedChatsSeed<'_> {
    type Value = Option<Vec<String>>;
    fn deserialize<D: de::Deserializer<'de>>(self, deserializer: D) -> Result<Self::Value, D::Error> {
        deserializer.deserialize_any(self)
    }
}

impl<'de> Visitor<'de> for ListedChatsSeed<'_> {
    type Value = Option<Vec<String>>;
    fn expecting(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result { formatter.write_str("any JSON value") }
    fn visit_seq<A: SeqAccess<'de>>(self, mut sequence: A) -> Result<Self::Value, A::Error> {
        while sequence.next_element::<IgnoredAny>()?.is_some() {}
        Ok(None)
    }
    fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
        let mut marked = false;
        let mut ids = Vec::new();
        while let Some(key) = map.next_key_seed(BoundedStringSeed(self.0))? {
            if key == "ids" {
                ids = match map.next_value_seed(BoundedValueSeed(self.0))? {
                    Value::Array(values) => values.into_iter().filter_map(text).collect(),
                    _ => Vec::new(),
                };
            } else {
                marked |= key == LIST_MARKER;
                map.next_value::<IgnoredAny>()?;
            }
        }
        Ok(marked.then_some(ids))
    }
    ignored_visits!(@scalars Option<Vec<String>>);
}

fn text(value: Value) -> Option<String> {
    match value {
        Value::String(text) => Some(text),
        _ => None,
    }
}

struct ChatBlock {
    character_id: String,
    chat_id: String,
    occurrence: u64,
}

struct ChatBlockVisitor<'a>(&'a RecordBudget);

impl<'de> Visitor<'de> for ChatBlockVisitor<'_> {
    type Value = Option<ChatBlock>;
    fn expecting(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result { formatter.write_str("any JSON value") }
    fn visit_seq<A: SeqAccess<'de>>(self, mut sequence: A) -> Result<Self::Value, A::Error> {
        while sequence.next_element::<IgnoredAny>()?.is_some() {}
        Ok(None)
    }
    fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
        let (mut character_id, mut chat_id) = (None, None);
        let mut occurrence = 0;
        let mut holds_chat = false;
        while let Some(key) = map.next_key_seed(BoundedStringSeed(self.0))? {
            match key.as_str() {
                "chaId" => character_id = text(map.next_value_seed(BoundedValueSeed(self.0))?),
                "chatId" => chat_id = text(map.next_value_seed(BoundedValueSeed(self.0))?),
                "chat" => {
                    occurrence += 1;
                    holds_chat = map.next_value_seed(IsObjectSeed)?;
                }
                _ => { map.next_value::<IgnoredAny>()?; }
            }
        }
        Ok(match (character_id, chat_id) {
            (Some(character_id), Some(chat_id)) if holds_chat => Some(ChatBlock { character_id, chat_id, occurrence }),
            _ => None,
        })
    }
    ignored_visits!(@scalars Option<ChatBlock>);
}

struct IsObjectSeed;

impl<'de> DeserializeSeed<'de> for IsObjectSeed {
    type Value = bool;
    fn deserialize<D: de::Deserializer<'de>>(self, deserializer: D) -> Result<bool, D::Error> {
        deserializer.deserialize_any(self)
    }
}

impl<'de> Visitor<'de> for IsObjectSeed {
    type Value = bool;
    fn expecting(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result { formatter.write_str("any JSON value") }
    fn visit_seq<A: SeqAccess<'de>>(self, mut sequence: A) -> Result<bool, A::Error> {
        while sequence.next_element::<IgnoredAny>()?.is_some() {}
        Ok(false)
    }
    fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<bool, A::Error> {
        while map.next_entry::<IgnoredAny, IgnoredAny>()?.is_some() {}
        Ok(true)
    }
    ignored_visits!(@scalars bool);
}

/// Stages the chat of a chat block.
struct StoredChatVisitor<'a> {
    seed: ConversationSeed<'a>,
    occurrence: u64,
}

impl<'de> Visitor<'de> for StoredChatVisitor<'_> {
    type Value = ();
    fn expecting(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result { formatter.write_str("a chat block") }
    fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<(), A::Error> {
        let record_bytes = self.seed.record_bytes;
        let mut seed = Some(self.seed);
        let mut occurrence = 0;
        while let Some(key) = map.next_key_seed(BoundedStringSeed(record_bytes))? {
            occurrence += u64::from(key == "chat");
            match seed.take_if(|_| key == "chat" && occurrence == self.occurrence) {
                Some(seed) => { map.next_value_seed(seed)?; }
                None => { map.next_value::<IgnoredAny>()?; }
            }
        }
        Ok(())
    }
}
