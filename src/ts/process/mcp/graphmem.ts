import { getChatVar } from "src/ts/parser/chatVar.svelte";
import { setSelectedChatVariable } from "../selectedChatVariables";
import { MCPClientLike } from "./internalmcp";
import type { MCPTool, RPCToolCallContent } from "./mcplib";
import { HypaProcesser } from "../memory/hypamemory";

/** A reading that follows many connections would otherwise return most of a large graph. */
const MAX_ENTRIES_PER_TERM = 30;

type GraphIndex = {
    name: string;
    summary: string;
    connections: string[];
};

export class GraphMemClient extends MCPClientLike {
    constructor() {
        super("internal:graphmem");
        this.serverInfo.serverInfo.name = "GraphMem";
        this.serverInfo.serverInfo.version = "1.0.0";
        this.serverInfo.instructions = "Memory management using graph database.";
    }

    async getToolList(): Promise<MCPTool[]> {
        return [{
            name: 'writeMemory',
            description: 'Write a memory entry to the graph database.',
            inputSchema: {
                type: 'object',
                properties: {
                    name: {
                        type: 'string',
                        description: 'The name of the memory entry.'
                    },
                    summary: {
                        type: 'string',
                        description: 'A brief summary of the memory entry.'
                    },
                    connections: {
                        type: 'array',
                        items: {
                            type: 'string',
                            description: 'Names of related memory entries.'
                        },
                        description: 'Connections to other memory entries.'
                    }
                },
                required: ['name', 'summary']
            }
        }, {
            name: 'readMemory',
            description: 'Read a memory entry from the graph database.',
            inputSchema: {
                type: 'object',
                properties: {
                    query: {
                        type: 'array',
                        items: {
                            type: 'string'
                        },
                        description: 'The query terms to search for memory entries.'
                    },
                    search_depth: {
                        type: 'number',
                        description: 'The depth of connections to explore in the graph. default is 2.',
                    }
                },
                required: ['query']
            }
        }];
    }

    async callTool(toolName: string, args: any): Promise<RPCToolCallContent[]> {
        try {
            switch (toolName) {
                case "writeMemory": {
                    return await this.handleWriteMemory(args);
                }
                case "readMemory": {
                    return await this.handleReadMemory(args);
                }
                default:
                    return [{ type: 'text', text: `Unknown tool: ${toolName}` }];
            }
        } catch (error: unknown) {
            const errorMessage = error instanceof Error ? error.message : 'Unknown error occurred';
            return [{ type: 'text', text: `Error: ${errorMessage}` }];
        }
    }

    private async handleWriteMemory(args: any): Promise<RPCToolCallContent[]> {
        
        const {
            name,
            summary,
            connections = []
        }: {
            name: string;
            summary: string;
            connections: string[];
        } = args;
        
        let graph: GraphIndex[] = []

        try {
            const stored = JSON.parse(getChatVar("graphmem_graph"));
            if (Array.isArray(stored)) graph = stored;
        } catch (error) {}

        graph.push({ name, summary, connections });

        setSelectedChatVariable("graphmem_graph", JSON.stringify(graph));
        return [{ type: 'text', text: `Memory entry "${name}" written successfully.` }];
    }

    private async handleReadMemory(args: any): Promise<RPCToolCallContent[]> {
        const {
            query,
            search_depth = 2,
        }: {
            query: string[];
            search_depth?: number;
            threshold?: number;
        } = args;

        let graph: GraphIndex[] = []

        try {
            graph = JSON.parse(getChatVar("graphmem_graph")) as GraphIndex[];
        } catch (error) {}

        if(!Array.isArray(query) || query.length === 0){
            return [{ type: 'text', text: `Query must be a non-empty array of strings.` }];
        }

        if(!Array.isArray(graph) || graph.length === 0){
            return [{ type: 'text', text: `No memory entries found in the graph database.` }];
        }

        const processer = new HypaProcesser();
        await processer.addText([...new Set(graph.map(g => g.name))]);

        const named = (name: string) => graph.filter(g => g.name === name);
        const searches = new Map<string, GraphIndex[]>();
        const search = async (term: string) => {
            let entries = searches.get(term);
            if(!entries){
                // The search ranks every entry, so only the closest names belong to the answer.
                entries = (await processer.similaritySearch(term)).slice(0, 3).flatMap(named);
                searches.set(term, entries);
            }
            return entries;
        };

        let results: {
            queryTerm: string;
            entries: GraphIndex[];
        }[] = [];
        for(let i=0;i<query.length;i++){
            
            const currentEntries = new Set<GraphIndex>();
            let found = search_depth > 0 ? await search(query[i]) : [];
            for(let depth = 1; found.length > 0; depth++){
                const newEntries = found.filter(entry => !currentEntries.has(entry));
                for(const entry of newEntries.slice(0, MAX_ENTRIES_PER_TERM - currentEntries.size)) currentEntries.add(entry);
                if(depth >= search_depth || currentEntries.size === MAX_ENTRIES_PER_TERM) break;

                found = [];
                for(const connection of new Set(newEntries.flatMap(e => e.connections ?? []))){
                    const connected = named(connection);
                    found.push(...(connected.length > 0 ? connected : await search(connection)));
                }
            }

            results.push({ queryTerm: query[i], entries: [...currentEntries] });
        }

        return [{ type: 'text', text: JSON.stringify(results, null, 2) }];
    }
}