import type { RisunestScreenContext } from './risunestScreenContext'

// risunestInspectElements: layout, computed styles and layout context of live screen elements.

export function createRisunestElementInspector(context: RisunestScreenContext) {
    return {
        async inspectElements(target?: unknown, query?: unknown): Promise<unknown> {
            void context
            void target
            void query
            throw new Error('risunestInspectElements is not implemented yet')
        },
    }
}
