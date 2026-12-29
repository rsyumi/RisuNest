import { language } from 'src/lang'

export function moduleCatalogText() {
    const scope = language.risuNest.moduleScope
    return {
        ...language.risuNest.moduleCatalog,
        ...scope,
        title: language.modules,
        chatInfo: scope.info,
        cancel: language.cancel,
        close: language.close,
        edit: language.editModule,
    }
}
