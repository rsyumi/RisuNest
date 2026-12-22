export function tokens(key, text) {
    const placeholders = text.match(/(?<!\{)\{\w*\}(?!\})|%\d+\$[ds]|%@/g) ?? []
    const commands = (text.match(/\{\{[^{}]+\}\}|@@role\s+\w+|@@emo/g) ?? []).map(command => {
        // Example asset names, button captions and variable names are prose.
        if (key === 'help.onboarding') return command.replace(/^\{\{getvar::[^:{}]+\}\}$/, '{{getvar::name}}')
        if (key === 'help.triggerScript') return command.replace(/^\{\{button::[^:{}]+::/, '{{button::Display::')
        return command.replace(/<[^<>]+>/g, '<name>')
    })
    if (key === 'help.emotion' && /\bneutral\b/.test(text)) commands.push('neutral')
    return [...placeholders, ...commands].sort().join(' ')
}
