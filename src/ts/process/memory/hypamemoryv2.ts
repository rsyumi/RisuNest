import { type HypaModel, localModels } from "./hypamemory";
import {
    HYPA_PREPROCESS_VERSION,
    hypaCacheKeys,
    hypaEmbeddingIdentity,
    type HypaEmbeddingIdentity,
} from "./hypaCacheKey";
import {
    consistentEmbeddings,
    getHypaEmbeddingCache,
    staleEmbeddingKeys,
    toVectorBuffer,
    type HypaEmbeddingEntry,
} from "src/ts/storage/hypaEmbeddingCache";
import { isContextModel, getContextProvider } from "./contextualEmbedding";
import { TaskRateLimiter, TaskCanceledError } from "./taskRateLimiter";
import { runEmbedding } from "../transformers";
import { globalFetch } from "src/ts/globalApi.svelte";
import { getDatabase } from "src/ts/storage/database.svelte";
import { appendLastPath } from "src/ts/util";
import { isMobile } from "src/ts/platform";
import { batchByTokenBudget, countUtf8Bytes } from "./embeddingBatch";

export interface HypaProcessorV2Options {
  signal?: AbortSignal;
  model?: HypaModel;
  customEmbeddingUrl?: string;
  oaiKey?: string;
  rateLimiter?: TaskRateLimiter;
}

export interface EmbeddingText<TMetadata> {
  id: string;
  content: string;
  metadata?: TMetadata;
}

export interface EmbeddingResult<TMetadata> extends EmbeddingText<TMetadata> {
  embedding: EmbeddingVector;
}

export type EmbeddingVector = number[] | Float32Array;

export class HypaProcessorV2<TMetadata> {
  private static readonly LOG_PREFIX = "[HypaProcessorV2]";
  public readonly options: HypaProcessorV2Options;
  private readonly customKey: string;
  private readonly customModel: string;
  public progressCallback: (queuedCount: number) => void = null;
  public vectors: Map<string, EmbeddingResult<TMetadata>> = new Map();

  public constructor(options?: HypaProcessorV2Options) {
    const db = getDatabase();

    this.options = {
      model: db.hypaModel || "MiniLM",
      customEmbeddingUrl: db.hypaCustomSettings?.url?.trim() || "",
      oaiKey: db.supaMemoryKey?.trim() || "",
      rateLimiter: new TaskRateLimiter(),
      ...options,
    };
    // Kept with the URL, since settings changed later can belong to another server.
    this.customKey = db.hypaCustomSettings?.key?.trim() || "";
    this.customModel = db.hypaCustomSettings?.model?.trim() || "";
  }

  public async addTexts(ebdTexts: EmbeddingText<TMetadata>[]): Promise<void> {
    await this.getEmbeds(ebdTexts, true);
  }

  public async similaritySearchScored(
    query: string
  ): Promise<[EmbeddingResult<TMetadata>, number][]> {
    const results = await this.similaritySearchScoredBatch([query]);
    return results[0];
  }

  public async similaritySearchScoredBatch(
    queries: string[]
  ): Promise<[EmbeddingResult<TMetadata>, number][][]> {
    if (queries.length === 0) {
      return [];
    }

    // Remove duplicate queries
    const uniqueQueries = [...new Set(queries)];

    // Convert queries to EmbeddingText array
    const ebdTexts: EmbeddingText<TMetadata>[] = uniqueQueries.map(
      (query, index) => ({
        id: `query-${index}`,
        content: query,
      })
    );

    // Get query embeddings (don't save to memory)
    const ebdResults = await this.getEmbeds(ebdTexts, false);

    const scoredResultsMap = new Map<
      string,
      [EmbeddingResult<TMetadata>, number][]
    >();

    // Calculate similarity for each unique query
    for (let i = 0; i < uniqueQueries.length; i++) {
      const ebdResult = ebdResults[i];

      const scoredVectors = Array.from(this.vectors.values())
        .map((vector): [EmbeddingResult<TMetadata>, number] => [
          vector,
          this.similarity(ebdResult.embedding, vector.embedding),
        ])
        .sort((a, b) => b[1] - a[1]);

      scoredResultsMap.set(uniqueQueries[i], scoredVectors);
    }

    return queries.map((query) => scoredResultsMap.get(query));
  }

  private async getEmbeds(
    ebdTexts: EmbeddingText<TMetadata>[],
    saveToMemory: boolean = true,
    skipCache: boolean = false
  ): Promise<EmbeddingResult<TMetadata>[]> {
    if (ebdTexts.length === 0) {
      return [];
    }

    const cache = getHypaEmbeddingCache();
    const pendingWrites: HypaEmbeddingEntry[] = [];
    const resultMap: Map<string, EmbeddingResult<TMetadata>> = new Map();
    const toEmbed: EmbeddingText<TMetadata>[] = [];

    const ctxProvider = isContextModel(this.options.model) ? getContextProvider(this.options.model) : null;
    const ctxGroups = new Map<string, string[]>();
    if (ctxProvider && saveToMemory) {
      const groups = new Map<TMetadata, EmbeddingText<TMetadata>[]>();
      for (const item of ebdTexts) {
        const g = groups.get(item.metadata) || [];
        g.push(item);
        groups.set(item.metadata, g);
      }
      for (const [, g] of groups) {
        const texts = g.map(item => item.content);
        for (const item of g) {
          ctxGroups.set(item.id, texts);
        }
      }
    }

    // Load cache: one batch call for the whole round, never one per chunk
    const keys = await this.getCacheKeys(ebdTexts, ctxGroups);
    let cached = new Map<string, { vector: Float32Array; dimensions: number }>();

    if (!skipCache) {
      cached = consistentEmbeddings(await cache.read([...new Set(keys.values())]));
    }

    for (const item of ebdTexts) {
      const { id, content, metadata } = item;

      // Use if already in memory
      if (this.vectors.has(id)) {
        resultMap.set(id, this.vectors.get(id));
        continue;
      }

      const hit = cached.get(keys.get(id));

      if (hit) {
        const ebdResult: EmbeddingResult<TMetadata> = {
          id,
          content,
          embedding: hit.vector,
          metadata,
        };

        // Save to memory
        if (saveToMemory) {
          this.vectors.set(id, ebdResult);
        }

        resultMap.set(id, ebdResult);
      } else {
        toEmbed.push(item);
      }
    }

    if (ctxProvider && toEmbed.length > 0 && saveToMemory) {
      const missMetadatas = new Set(
        toEmbed.map((item) => item.metadata).filter(Boolean)
      );

      const additionalItems = ebdTexts.filter(
        (item) =>
          item.metadata &&
          missMetadatas.has(item.metadata) &&
          !toEmbed.some((e) => e.id === item.id)
      );

      for (const item of additionalItems) {
        resultMap.delete(item.id);
        if (this.vectors.has(item.id)) {
          this.vectors.delete(item.id);
        }
      }

      toEmbed.push(...additionalItems);
    }

    if (toEmbed.length === 0) {
      return ebdTexts.map((item) => resultMap.get(item.id));
    }

    // Chunking array
    const chunkSize = await this.getOptimalChunkSize();

    // Debug log for optimal chunk size
    console.debug(
      HypaProcessorV2.LOG_PREFIX,
      `Optimal chunk size for ${this.options.model}: ${chunkSize}`
    );

    if (ctxProvider && saveToMemory) {
      const metadataGroups = new Map<TMetadata, EmbeddingText<TMetadata>[]>();
      for (const item of toEmbed) {
        const key = item.metadata;
        const group = metadataGroups.get(key) || [];
        group.push(item);
        metadataGroups.set(key, group);
      }

      const groupEntries = Array.from(metadataGroups.entries());
      const groups = groupEntries.map(([, group]) =>
        group.map((item) => item.content)
      );

      const results = await ctxProvider.embedDocumentGroups(groups, this.options.signal);

      for (let i = 0; i < groupEntries.length; i++) {
        const [, group] = groupEntries[i];
        const embeddings = results[i];

        for (let j = 0; j < group.length; j++) {
          const { id, content, metadata } = group[j];
          const embedding = embeddings[j];

          const ebdResult: EmbeddingResult<TMetadata> = {
            id, content, embedding, metadata
          };

          pendingWrites.push(this.cacheEntry(keys.get(id), embedding));

          if (saveToMemory) {
            this.vectors.set(id, ebdResult);
          }

          resultMap.set(id, ebdResult);
        }
      }
    } else if (this.isLocalModel()) {
      // Local model: Sequential processing
      const chunks = this.chunkArray(toEmbed, chunkSize);
      for (let i = 0; i < chunks.length; i++) {
        this.options.signal?.throwIfAborted();
        // Progress callback
        this.progressCallback?.(chunks.length - i - 1);

        const chunk = chunks[i];
        const embeddings = await this.getLocalEmbeds(
          chunk.map((item) => item.content)
        );

        for (let j = 0; j < embeddings.length; j++) {
          const embedding = embeddings[j];
          const { id, content, metadata } = chunk[j];

          const ebdResult: EmbeddingResult<TMetadata> = {
            id,
            content,
            embedding,
            metadata,
          };

          // Save to DB
          pendingWrites.push(this.cacheEntry(keys.get(id), embedding));

          // Save to memory
          if (saveToMemory) {
            this.vectors.set(id, ebdResult);
          }

          resultMap.set(id, ebdResult);
        }
      }
    } else {
      // API model: Parallel processing
      const chunks = batchByTokenBudget(toEmbed, toEmbed.map((item) => countUtf8Bytes(item.content)), 50);
      const embeddingTasks = chunks.map((chunk) => {
        const contents = chunk.map((item) => item.content);

        return () => this.getAPIEmbeds(contents);
      });

      // Progress callback
      this.options.rateLimiter.taskQueueChangeCallback = this.progressCallback;

      const batchResult = await this.options.rateLimiter.executeBatch<
        EmbeddingVector[]
      >(embeddingTasks, this.options.signal);
      const errors: Error[] = [];

      const chunksSavePromises = batchResult.results.map(async (result, i) => {
        if (!result.success) {
          errors.push(result.error);
          return;
        }

        if (!result.data) {
          errors.push(new Error("No embeddings found in the response."));
          return;
        }

        const chunk = chunks[i];
        for (let j = 0; j < result.data.length; j++) {
          const embedding = result.data[j];
          const { id, content, metadata } = chunk[j];

          const ebdResult: EmbeddingResult<TMetadata> = {
            id,
            content,
            embedding,
            metadata,
          };

          // Save to DB
          pendingWrites.push(this.cacheEntry(keys.get(id), embedding));

          // Save to memory
          if (saveToMemory) {
            this.vectors.set(id, ebdResult);
          }

          resultMap.set(id, ebdResult);
        }
      });

      await Promise.all(chunksSavePromises);

      // Throw major error if there are errors
      if (errors.length > 0) {
        const majorError =
          errors.find((error) => !(error instanceof TaskCanceledError)) ||
          errors[0];

        throw majorError;
      }
    }

    if (pendingWrites.length > 0) {
      await cache.write(pendingWrites);
    }

    // A cached vector that disagrees with the freshly computed width belongs to
    // a model that answers under the same identity. Recompute those.
    const stale = new Set(
      staleEmbeddingKeys(cached, pendingWrites[0]?.dimensions ?? 0)
    );

    if (stale.size > 0) {
      const outdated = ebdTexts.filter((item) => stale.has(keys.get(item.id)));

      for (const item of outdated) {
        resultMap.delete(item.id);
        this.vectors.delete(item.id);
      }

      const recomputed = await this.getEmbeds(outdated, saveToMemory, true);

      for (let i = 0; i < outdated.length; i++) {
        resultMap.set(outdated[i].id, recomputed[i]);
      }
    }

    return ebdTexts.map((item) => resultMap.get(item.id));
  }

  private cacheIdentity(): HypaEmbeddingIdentity {
    return hypaEmbeddingIdentity(
      this.options.model,
      this.options.customEmbeddingUrl,
      this.customModel
    );
  }

  private cacheEntry(key: string, embedding: EmbeddingVector): HypaEmbeddingEntry {
    const identity = this.cacheIdentity();

    return {
      key,
      producer: "hypa-v2",
      model: identity.model,
      endpoint: identity.endpoint || null,
      preprocessVersion: HYPA_PREPROCESS_VERSION,
      dimensions: embedding.length,
      vector: toVectorBuffer(embedding),
    };
  }

  private similarity(a: EmbeddingVector, b: EmbeddingVector): number {
    let dot = 0;
    let magA = 0;
    let magB = 0;

    for (let i = 0; i < a.length; i++) {
      dot += a[i] * b[i];
      magA += a[i] * a[i];
      magB += b[i] * b[i];
    }

    return dot / (Math.sqrt(magA) * Math.sqrt(magB));
  }

  private async getCacheKeys(
    ebdTexts: EmbeddingText<TMetadata>[],
    ctxGroups: Map<string, string[]>
  ): Promise<Map<string, string>> {
    const identity = this.cacheIdentity();
    const ctxProvider = isContextModel(this.options.model)
      ? getContextProvider(this.options.model)
      : null;

    // Items of one group share its text array, so its suffix is hashed once.
    const suffixOf = new Map<string[] | undefined, string>();
    const contextSuffix = (texts: string[] | undefined): string => {
      let suffix = suffixOf.get(texts);
      if (suffix === undefined) {
        suffix = ctxProvider?.getCacheKeySuffix(texts) ?? "";
        suffixOf.set(texts, suffix);
      }
      return suffix;
    };
    const inputs = ebdTexts.map((item) => ({
      producer: "hypa-v2" as const,
      content: item.content,
      identity,
      contextSuffix: contextSuffix(ctxGroups.get(item.id)),
    }));
    const keys = await hypaCacheKeys(inputs);

    // Repeated text in one group gets a different vector at each position, so a
    // group whose keys collide keys every chunk by its position.
    const members = new Map<string[], number[]>();
    ebdTexts.forEach((item, index) => {
      const group = ctxGroups.get(item.id);
      if (!group) return;
      const indexes = members.get(group);
      if (indexes) indexes.push(index);
      else members.set(group, [index]);
    });
    const positional = [...members.values()]
      .filter((indexes) => new Set(indexes.map((index) => keys[index])).size !== indexes.length)
      .flatMap((indexes) => indexes.map((index, position) => ({ index, position })));
    if (positional.length > 0) {
      const positionalKeys = await hypaCacheKeys(
        positional.map(({ index, position }) => ({
          ...inputs[index],
          contextSuffix: `${inputs[index].contextSuffix}|index:${position}`,
        }))
      );
      positional.forEach(({ index }, i) => {
        keys[index] = positionalKeys[i];
      });
    }

    return new Map(ebdTexts.map((item, index) => [item.id, keys[index]]));
  }

  private getOptimalChunkSize(): number {
    // API
    if (!this.isLocalModel()) {
      return 50;
    }

    // WebGPU
    if ("gpu" in navigator) {
      return isMobile ? 5 : 10;
    }

    // WASM
    const cpuCores = (navigator as Navigator).hardwareConcurrency || 4;
    const baseChunkSize = isMobile ? Math.floor(cpuCores / 2) : cpuCores;

    return Math.min(baseChunkSize, 10);
  }

  private isLocalModel(): boolean {
    return Object.keys(localModels.models).includes(this.options.model);
  }

  private chunkArray<T>(array: T[], size: number): T[][] {
    const chunks: T[][] = [];

    for (let i = 0; i < array.length; i += size) {
      chunks.push(array.slice(i, i + size));
    }

    return chunks;
  }

  private async getLocalEmbeds(contents: string[]): Promise<EmbeddingVector[]> {
    const results: Float32Array[] = await runEmbedding(
      contents,
      localModels.models[this.options.model],
      localModels.gpuModels.includes(this.options.model) ? "webgpu" : "wasm",
      this.options.signal
    );

    return results;
  }

  private async getAPIEmbeds(contents: string[]): Promise<EmbeddingVector[]> {
    this.options.signal?.throwIfAborted();
    const db = getDatabase();
    let response = null;

    if (this.options.model === "custom") {
      if (!this.options.customEmbeddingUrl) {
        throw new Error("Custom model requires a Custom Server URL");
      }

      const replaceUrl = this.options.customEmbeddingUrl.endsWith("/embeddings")
        ? this.options.customEmbeddingUrl
        : appendLastPath(this.options.customEmbeddingUrl, "embeddings");

      const fetchArgs = {
        abortSignal: this.options.signal,
        headers: {
          ...(this.customKey
            ? { Authorization: "Bearer " + this.customKey }
            : {}),
        },
        body: {
          input: contents,
          ...(this.customModel ? { model: this.customModel } : {}),
        },
      };

      response = await globalFetch(replaceUrl, fetchArgs);
    } else if (
      ["ada", "openai3small", "openai3large"].includes(this.options.model)
    ) {
      const models = {
        ada: "text-embedding-ada-002",
        openai3small: "text-embedding-3-small",
        openai3large: "text-embedding-3-large",
      };

      const fetchArgs = {
        abortSignal: this.options.signal,
        headers: {
          Authorization:
            "Bearer " +
            (this.options.oaiKey?.trim() || db.supaMemoryKey?.trim()),
        },
        body: {
          input: contents,
          model: models[this.options.model],
        },
      };

      response = await globalFetch(
        "https://api.openai.com/v1/embeddings",
        fetchArgs
      );
    } else if (isContextModel(this.options.model)) {
      const provider = getContextProvider(this.options.model);
      return await provider.embedQueries(contents, this.options.signal);
    } else {
      throw new Error(`Unsupported model: ${this.options.model}`);
    }

    this.options.signal?.throwIfAborted();
    if (!response.ok || !response.data.data) {
      throw new Error(JSON.stringify(response.data));
    }

    const embeddings: EmbeddingVector[] = response.data.data.map(
      (item: { embedding: EmbeddingVector }) => {
        if (!item.embedding) {
          throw new Error("No embeddings found in the response.");
        }

        return item.embedding;
      }
    );

    return embeddings;
  }
}
