// @vitest-environment jsdom
import { describe, it, expect } from 'vitest'
import { applyHiddenImageTheme, hiddenImageDataUri, hiddenImageSrc, hideCssImageUrls, hideStyleSheetImages, renderHiddenImageSvg } from '../hideImages'

// The explicit <body> keeps a leading <style> in the body
const parse = (html: string) => new DOMParser().parseFromString(`<body>${html}`, 'text/html').body
const placeholderUrl = `url("${hiddenImageSrc}")`
const leaked = 'https://example.com/leak.png'

describe('hideCssImageUrls', () => {
    it('replaces quoted, unquoted and nested urls', () => {
        expect(hideCssImageUrls(`background:url(${leaked}) center/cover`)).toBe(`background:${placeholderUrl} center/cover`)
        expect(hideCssImageUrls(`background-image:linear-gradient(red, blue), url('a(1).png')`)).toBe(`background-image:linear-gradient(red, blue), ${placeholderUrl}`)
        expect(hideCssImageUrls(`content:URL("data:image/png;base64,AAAA")`)).toBe(`content:${placeholderUrl}`)
    })

    it('replaces image-set as a whole', () => {
        expect(hideCssImageUrls(`background-image:-webkit-image-set("a.png" 1x, url(b.png) 2x)`)).toBe(`background-image:${placeholderUrl}`)
    })

    it('keeps fragment references', () => {
        expect(hideCssImageUrls('fill:url(#grad)')).toBe('fill:url(#grad)')
    })

    it('does not take a quote inside a comment or an unquoted url as the start of a string', () => {
        expect(hideCssImageUrls(`/* url(' */ color:red`)).toBe(`/* url(' */ color:red`)
        expect(hideCssImageUrls(`/* url(' */ background:url(${leaked});color:red`)).toBe(`/* url(' */ background:${placeholderUrl};color:red`)
        expect(hideCssImageUrls(`background:url(a"b);color:red`)).toBe(`background:${placeholderUrl};color:red`)
        expect(hideCssImageUrls(`background:url(a'b(c);color:red`)).toBe(`background:${placeholderUrl};color:red`)
        expect(hideCssImageUrls(`background:-webkit-image-set(url(a"b) 1x);color:red`)).toBe(`background:${placeholderUrl};color:red`)
    })

    it('leaves url( inside CSS strings alone', () => {
        expect(hideCssImageUrls(`content:'url(x.png)'`)).toBe(`content:'url(x.png)'`)
        expect(hideCssImageUrls(`content:"url(x.png)";background:url(${leaked})`)).toBe(`content:"url(x.png)";background:${placeholderUrl}`)
        expect(hideCssImageUrls(`content:"a\\"url(x.png)"`)).toBe(`content:"a\\"url(x.png)"`)
    })

    it('reads escaped function names the way CSS does', () => {
        // each of these is url( to the browser
        for(const name of ['\\url', 'u\\rl', '\\75 rl', '\\000075rl', '\\55 RL', 'u\\72\\6c']){
            expect(hideCssImageUrls(`background:${name}(${leaked});color:red`)).toBe(`background:${placeholderUrl};color:red`)
        }
        expect(hideCssImageUrls(`background-image:\\69mage-set("a.png" 1x)`)).toBe(`background-image:${placeholderUrl}`)
        expect(hideCssImageUrls(`background-image:-webkit-image-\\73 et("a.png" 1x)`)).toBe(`background-image:${placeholderUrl}`)
    })

    it('scans the argument of an escaped url( as an unquoted url', () => {
        expect(hideCssImageUrls(`background:\\url(a/*b);background-image:url(${leaked})`)).toBe(`background:${placeholderUrl};background-image:${placeholderUrl}`)
        expect(hideCssImageUrls(`background:image-set(\\url(a/*b) 1x);color:red`)).toBe(`background:${placeholderUrl};color:red`)
    })

    it('leaves names that only contain an escaped url alone', () => {
        // myurl( and 1url( are other functions, and 2url is a dimension
        const values = [`background:my\\75 rl(${leaked})`, `background:\\31 url(${leaked})`, `width:2\\75 rl(${leaked})`, `content:"\\75 rl(${leaked})"`]
        for(const value of values){
            expect(hideCssImageUrls(value)).toBe(value)
        }
    })
})

describe('hideStyleSheetImages', () => {
    it('leaves fonts and cursors alone', () => {
        const out = hideStyleSheetImages(`@font-face{font-family:x;src:url(x.woff2)}.a{cursor:url(c.png),auto;background:url(${leaked})}`)
        expect(out).toContain('url(x.woff2)')
        expect(out).toContain('url(c.png)')
        expect(out).not.toContain(leaked)
    })

    it('keeps fonts and imports when the sheet does not parse', () => {
        // the missing '}' makes css.parse throw, so the text fallback runs
        const out = hideStyleSheetImages(`@import url("a.css");@font-face{font-family:x;src:url(x.woff2)}.a{background:url(${leaked})`)
        expect(out).toContain('@import url("a.css");')
        expect(out).toContain('src:url(x.woff2)')
        expect(out).not.toContain(leaked)
    })

    it('does not let braces, quotes or comments inside an unquoted url shield urls in the fallback', () => {
        const preludes = ['@import url(a{.css);', '@import url(a"b.css);', '@import url(a/*.css);', '@font-face{src:url(a}b.woff)}']
        for(const prelude of preludes){
            const out = hideStyleSheetImages(`${prelude}.a{background:url(${leaked})}.b{content:"}";color:blue`)
            expect(out.startsWith(prelude)).toBe(true)
            expect(out).not.toContain(leaked)
        }
    })

    it('does not let a quoted @import shield urls in the fallback', () => {
        const out = hideStyleSheetImages(`.a{content:"@import";background:url(${leaked})`)
        expect(out).toContain('content:"@import"')
        expect(out).not.toContain(leaked)
    })

    it('does not drop later rules in the fallback over a stray quote or a url in a string', () => {
        // the missing '}' at the end makes css.parse throw, so the text fallback runs
        const sheets = [
            `.a{/* url(' */color:red}.b{background:url(${leaked})}.c{color:blue`,
            `.a{background:url(a"b)}.b{background:url(${leaked})}.c{color:blue`,
            `.a{content:'url(${leaked})'}.b{background:url(${leaked})}.c{color:blue`,
        ]
        for(const sheet of sheets){
            const out = hideStyleSheetImages(sheet)
            expect(out).toContain(`.b{background:${placeholderUrl}}`)
            expect(out.endsWith('.c{color:blue')).toBe(true)
        }
        expect(hideStyleSheetImages(sheets[0])).toContain(`.a{/* url(' */color:red}`)
        expect(hideStyleSheetImages(sheets[2])).toContain(`.a{content:'url(${leaked})'}`)
    })

    it('hides escaped urls in parsed and unparsed sheets', () => {
        const parsed = hideStyleSheetImages(`.a{background:\\75 rl(${leaked})}`)
        expect(parsed).not.toContain(leaked)
        // the missing '}' at the end makes css.parse throw, so the text fallback runs
        const unparsed = hideStyleSheetImages(`.a{background:\\url(a/*b)}.b{background:u\\rl(${leaked})}.c{color:blue`)
        expect(unparsed).toContain(`.a{background:${placeholderUrl}}.b{background:${placeholderUrl}}`)
        expect(unparsed.endsWith('.c{color:blue')).toBe(true)
    })

    it('returns sheets with escapes but no image function as they are', () => {
        const sheet = `.a::before { content: "\\201C"; }\n.b {}\n.c { font-family: \\75 rl; }`
        expect(hideStyleSheetImages(sheet)).toBe(sheet)
    })

    it('reaches into nested at-rules and keyframes', () => {
        const out = hideStyleSheetImages(`@media (min-width:1px){.a{background:url(${leaked})}}@keyframes k{from{background:url(${leaked})}}`)
        expect(out).not.toContain(leaked)
    })
})

describe('hidden image theming', () => {
    it('draws the placeholder in the given scheme colors', () => {
        const svg = renderHiddenImageSvg({ darkbg: '#123456', darkBorderc: 'rgb(1, 2, 3)', textcolor2: 'red' })
        expect(svg).toContain('fill="#123456"')
        expect(svg).toContain('stroke="rgb(1, 2, 3)"')
        expect(svg).toContain('stroke="red"')
    })

    it('falls back on values that are not plain colors', () => {
        const svg = renderHiddenImageSvg({ darkbg: '"/><script>alert(1)</script>' })
        expect(svg).not.toContain('script')
        expect(svg).toContain('fill="#21222c"')
    })

    it('themes only real css urls, not ones in strings or comments', () => {
        const root = parse(`<div style="/* url(' */ background:url(${hiddenImageSrc});color:red"></div><p style="content:'url(${hiddenImageSrc})'"></p><style>.a{content:"url(${hiddenImageSrc})"}/* url(" */.b{background:url(${hiddenImageSrc})}.c{color:red}</style>`)
        applyHiddenImageTheme(root)
        const uri = hiddenImageDataUri()
        expect(root.querySelector('div').getAttribute('style')).toBe(`/* url(' */ background:url("${uri}");color:red`)
        expect(root.querySelector('p').getAttribute('style')).toBe(`content:'url(${hiddenImageSrc})'`)
        expect(root.querySelector('style').textContent).toBe(`.a{content:"url(${hiddenImageSrc})"}/* url(" */.b{background:url("${uri}")}.c{color:red}`)
    })

    it('swaps the placeholder in image attributes, style attributes and style text', () => {
        const root = parse(`<img src="${hiddenImageSrc}"><video poster="${hiddenImageSrc}"></video><svg><image href="${hiddenImageSrc}"></image></svg><div style="background:url(&quot;${hiddenImageSrc}&quot;)"></div><style>.a{background:url("${hiddenImageSrc}")}</style>`)
        applyHiddenImageTheme(root, { darkbg: '#abcdef' })
        expect(root.innerHTML).not.toContain(hiddenImageSrc)
        const src = root.querySelector('img').getAttribute('src')
        expect(src.startsWith('data:image/svg+xml,')).toBe(true)
        expect(decodeURIComponent(src)).toContain('#abcdef')
        expect(root.querySelector('video').getAttribute('poster')).toBe(src)
        expect(root.querySelector('image').getAttribute('href')).toBe(src)
        expect(root.querySelector('div').getAttribute('style')).toContain(src)
        expect(root.querySelector('style').textContent).toContain(src)
    })
})
