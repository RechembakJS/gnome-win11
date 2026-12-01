// Markdown simples → marcação Pango, em blocos: texto e código.
// Suporta: **negrito**, *itálico*/_itálico_, `código`, blocos ```, títulos #,
// listas (-, *, 1.), citações > e links [texto](url).

import GLib from 'gi://GLib';

function esc(s) {
    return GLib.markup_escape_text(s, -1);
}

function inline(text) {
    // separa o código em linha antes de escapar o resto
    const parts = text.split(/(`[^`\n]+`)/g);
    return parts.map(p => {
        if (p.length > 1 && p.startsWith('`') && p.endsWith('`'))
            return `<tt>${esc(p.slice(1, -1))}</tt>`;
        let s = esc(p);
        s = s.replace(/\[([^\]\n]+)\]\(([^)\s]+)\)/g, '<u>$1</u> <span alpha="60%">($2)</span>');
        s = s.replace(/\*\*([^*\n]+)\*\*/g, '<b>$1</b>');
        s = s.replace(/__([^_\n]+)__/g, '<b>$1</b>');
        s = s.replace(/(^|[^*\w])\*([^*\n]+)\*(?!\w)/g, '$1<i>$2</i>');
        s = s.replace(/(^|[^_\w])_([^_\n]+)_(?!\w)/g, '$1<i>$2</i>');
        s = s.replace(/~~([^~\n]+)~~/g, '<s>$1</s>');
        return s;
    }).join('');
}

// → [{type: 'text', markup}, {type: 'code', text, lang}]
export function renderMarkdown(src) {
    const blocks = [];
    const lines = (src ?? '').replace(/\r/g, '').split('\n');
    let buf = [];
    const flush = () => {
        // tira linhas vazias das pontas
        while (buf.length && !buf[0].trim())
            buf.shift();
        while (buf.length && !buf[buf.length - 1].trim())
            buf.pop();
        if (buf.length)
            blocks.push({type: 'text', markup: buf.join('\n')});
        buf = [];
    };
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const fence = line.match(/^\s*```\s*([\w+-]*)\s*$/);
        if (fence) {
            flush();
            const code = [];
            i++;
            while (i < lines.length && !/^\s*```\s*$/.test(lines[i]))
                code.push(lines[i++]);
            blocks.push({type: 'code', text: code.join('\n'), lang: fence[1]});
            continue;
        }
        let m;
        if ((m = line.match(/^(#{1,6})\s+(.*)$/))) {
            const size = m[1].length <= 2 ? 'large' : 'medium';
            buf.push(`<span size="${size}"><b>${inline(m[2])}</b></span>`);
        } else if ((m = line.match(/^(\s*)[-*+]\s+(.*)$/))) {
            const depth = Math.min(3, Math.floor(m[1].length / 2));
            buf.push(`${'    '.repeat(depth)}•  ${inline(m[2])}`);
        } else if ((m = line.match(/^(\s*)(\d+)[.)]\s+(.*)$/))) {
            const depth = Math.min(3, Math.floor(m[1].length / 2));
            buf.push(`${'    '.repeat(depth)}${m[2]}.  ${inline(m[3])}`);
        } else if ((m = line.match(/^>\s?(.*)$/))) {
            buf.push(`<span alpha="75%">▎ ${inline(m[1])}</span>`);
        } else if (/^\s*([-*_])\s*\1\s*\1[\s\-*_]*$/.test(line)) {
            buf.push('<span alpha="40%">──────────</span>');
        } else {
            buf.push(inline(line));
        }
    }
    flush();
    return blocks;
}
