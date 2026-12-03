const theaterReader = (() => {
    const blockSelector = 'p,h1,h2,h3,h4,h5,h6,li,td,th,pre,summary';
    const tags = ['p','br','div','span','strong','b','em','i','u','s','del','mark','small',
        'h1','h2','h3','h4','h5','h6','blockquote','ul','ol','li','table','thead','tbody',
        'tfoot','tr','td','th','caption','pre','code','hr','section','article','details','summary'];
    const styles = ['text-align', 'font-weight', 'font-style', 'text-decoration', 'border-style'];
    const $ = id => document.getElementById('mt-' + id);
    let selectedAnchor = null;
    let shownWork = null;

    function fragment(body, format) {
        const result = document.createDocumentFragment();
        if (format === 'html' || format === 'markdown') {
            const source = body.trim().replace(/^```(?:html|markdown|md)?\s*\n([\s\S]*?)\n```$/i, '$1');
            const markup = format === 'markdown' ? marked.parse(source, { async: false }) : source;
            const safe = DOMPurify.sanitize(markup, {
                RETURN_DOM_FRAGMENT: true, ALLOWED_TAGS: tags, ALLOWED_ATTR: ['style','rowspan','colspan','open'],
                ALLOW_DATA_ATTR: false, ALLOW_ARIA_ATTR: false, KEEP_CONTENT: true,
                FORBID_TAGS: ['script','style','iframe','object','embed','form','svg','math','img','link','meta','base']
            });
            for (const node of safe.querySelectorAll('[style]')) {
                const kept = styles.map(property => [property, node.style.getPropertyValue(property)])
                    .filter(([,value]) => value && !/[();]/.test(value));
                node.removeAttribute('style');
                for (const [property, value] of kept) node.style.setProperty(property, value);
            }
            result.append(safe);
        } else {
            for (const text of body.split(/\n\s*\n/)) {
                const paragraph = document.createElement('p');
                paragraph.textContent = text;
                result.append(paragraph);
            }
        }
        return result;
    }

    function blocks(root) {
        const nodes = [...root.querySelectorAll(blockSelector)].filter(node => !node.querySelector(blockSelector));
        if (!nodes.length && root.textContent.trim()) return [root];
        const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
        const ungrouped = [];
        while (walker.nextNode()) {
            const node = walker.currentNode;
            if (node.textContent.trim() && !nodes.some(block => block.contains(node))) ungrouped.push(node);
        }
        for (const node of ungrouped) {
            const span = document.createElement('span');
            node.before(span);
            span.append(node);
            nodes.push(span);
        }
        return nodes.sort((a, b) => a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1);
    }

    function describeBlocks(root) {
        return blocks(root).map((node, index) => ({ node, index, text: node.textContent }));
    }

    function textBlocks(body, format) {
        const sandbox = document.createElement('div');
        sandbox.append(fragment(body, format));
        return describeBlocks(sandbox).map(({ text }) => text);
    }

    function locate(anchor, rows) {
        const original = rows[anchor.index];
        if (original?.text === anchor.block && original.text.slice(anchor.start, anchor.end) === anchor.quote) {
            return { row: original, start: anchor.start, end: anchor.end };
        }
        const candidates = rows.filter(row => row.text.includes(anchor.quote));
        if (candidates.length !== 1) return null;
        const row = candidates[0];
        const start = row.text.indexOf(anchor.quote);
        if (row.text.indexOf(anchor.quote, start + 1) !== -1) return null;
        return { row, start, end: start + anchor.quote.length };
    }

    function anchorFor(index, block, start, end, revision) {
        return { index, block, start, end, quote: block.slice(start, end), revision };
    }

    function anchorFromSelection() {
        const selection = document.getSelection();
        if (!selection?.rangeCount || selection.isCollapsed || !shownWork) return null;
        const range = selection.getRangeAt(0);
        const body = $('body');
        if (!body.contains(range.startContainer) || !body.contains(range.endContainer)) return null;
        const row = shownWork.rows.find(({node}) => node.contains(range.startContainer) && node.contains(range.endContainer));
        if (!row) return null;
        const prefix = document.createRange();
        prefix.selectNodeContents(row.node);
        prefix.setEnd(range.startContainer, range.startOffset);
        const raw = range.toString();
        const quote = raw.trim().slice(0, 800);
        if (!quote) return null;
        const start = prefix.toString().length + (raw.length - raw.trimStart().length);
        return anchorFor(row.index, row.text, start, start + quote.length, shownWork.revision);
    }

    function paintMarks(rows, annotations) {
        const byBlock = new Map();
        for (const annotation of annotations) {
            const match = locate(annotation.anchor, rows);
            if (!match) continue;
            const intervals = byBlock.get(match.row.node) || [];
            intervals.push({ ...match, annotation });
            byBlock.set(match.row.node, intervals);
        }
        for (const [node, intervals] of byBlock) {
            const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
            const textNodes = [];
            while (walker.nextNode()) textNodes.push(walker.currentNode);
            let offset = 0;
            for (const textNode of textNodes) {
                const length = textNode.length;
                const end = offset + length;
                const overlaps = intervals.filter(item => item.start < end && item.end > offset);
                if (overlaps.length) {
                    const edges = [...new Set([offset, end, ...overlaps.flatMap(item => [
                        Math.max(offset, item.start), Math.min(end, item.end)
                    ])])].sort((a, b) => a - b);
                    const result = document.createDocumentFragment();
                    for (let i = 0; i < edges.length - 1; i++) {
                        const start = edges[i], next = edges[i + 1];
                        const value = textNode.data.slice(start - offset, next - offset);
                        const items = overlaps.filter(item => item.start < next && item.end > start);
                        if (!items.length) result.append(value);
                        else {
                            const mark = document.createElement('span');
                            const kinds = new Set(items.map(item => item.annotation.authorType));
                            mark.className = 'mt-underline mt-underline-' + (kinds.size > 1 ? 'both' : [...kinds][0]);
                            mark.role = 'button';
                            mark.tabIndex = 0;
                            mark.dataset.annotations = items.map(item => item.annotation.id).join(' ');
                            mark.textContent = value;
                            result.append(mark);
                        }
                    }
                    textNode.replaceWith(result);
                }
                offset = end;
            }
        }
    }

    function closeThread() {
        const thread = $('note-thread');
        thread.hidden = true;
        $('note-slot').append(thread);
        $('note-reply').value = '';
        $('new-note').hidden = true;
        selectedAnchor = null;
    }

    function render(work, version = null) {
        const body = $('body');
        closeThread();
        const record = version || work;
        body.replaceChildren(fragment(record?.body || '', record?.format || 'text'));
        const rows = describeBlocks(body);
        shownWork = work ? { rows, revision: record.revision || 0, work, archived: !!version } : null;
        if (!work) return;
        const annotations = (work.annotations || []).filter(item => !version || item.anchor.revision <= version.revision);
        paintMarks(rows, annotations);
        $('version-status').textContent = version ? '正在阅读旧版正文' : '';
        $('back-to-current').hidden = !version;
    }

    function authorCaption(note) {
        const owner = db.characters.find(character => character.id === shownWork?.work.characterId);
        return note.authorType === 'user' ? (owner?.myName || '我') : (note.authorName || '角色');
    }

    function showThread(anchor, annotations = [], archived = false, draftText = '', referenceNode = null) {
        const match = shownWork && locate(anchor, shownWork.rows);
        selectedAnchor = !archived && match ? anchorFor(match.row.index, match.row.text, match.start, match.end, shownWork.revision) : null;
        $('note-quote').textContent = '“' + anchor.quote + '”';
        const list = $('note-list');
        list.replaceChildren();
        const ordered=[],seen=new Set();
        const appendNote=note=>{if(!seen.has(note.id)){seen.add(note.id);ordered.push(note);}};
        for(const note of annotations){
            if(note.replyTo)continue;
            appendNote(note);
            for(const reply of annotations.filter(n=>n.replyTo===note.id))appendNote(reply);
        }
        for(const note of annotations)appendNote(note);
        for (const note of ordered) {
            const card = document.createElement('div');
            card.className = 'mt-note mt-note-' + note.authorType;
            const byline = document.createElement('div');
            byline.className = 'mt-note-byline';
            const author = note.authorType === 'char' && db.characters.find(character => character.id === note.authorId);
            const owner = db.characters.find(character => character.id === shownWork?.work.characterId);
            const avatar = note.authorType === 'user' ? owner?.myAvatar : author?.avatar;
            if (typeof avatar === 'string' && avatar) {
                const image = document.createElement('img');
                image.alt = '';
                if (/^data:image\/(?:png|jpeg|webp|gif|avif);base64,/i.test(avatar)) {
                    image.src = avatar;
                } else {
                    try {
                        const src = new URL(avatar, document.baseURI);
                        if (['https:', 'http:', 'blob:'].includes(src.protocol)) image.src = src.href;
                    } catch {}
                }
                if (image.hasAttribute('src')) byline.append(image);
            }
            byline.append(authorCaption(note));
            if(note.authorType==='char'&&note.replyTo){
                card.style.marginInlineStart='14px';
                const replyLabel=document.createElement('small');
                replyLabel.textContent=' · 回复你的批注';
                replyLabel.style.opacity='0.75';
                byline.append(replyLabel);
            }
            const body = document.createElement('div');
            body.textContent = note.content || '划了一条线';
            card.append(byline, body);
            list.append(card);
        }

        const thread = $('note-thread');
        const body = $('body');
        let anchorNode = match?.row.node || referenceNode;
        while (anchorNode && anchorNode !== body) {
            const restricted = anchorNode.parentElement?.closest('p,h1,h2,h3,h4,h5,h6,table,ul,ol,summary,pre,details');
            if (!restricted || restricted === body || !body.contains(restricted)) break;
            anchorNode = restricted;
        }
        if (anchorNode && anchorNode !== body && body.contains(anchorNode)) anchorNode.after(thread);
        else $('note-slot').append(thread);
        $('note-compose').hidden = !selectedAnchor || annotations.length > 0;
        $('open-note-compose').hidden = !selectedAnchor || annotations.length === 0;
        $('note-reply').value = draftText;
        thread.hidden = false;
        thread.scrollIntoView({ block: 'nearest' });
    }

    function openSelected() {
        if (shownWork?.archived) return;
        const anchor = anchorFromSelection();
        if (!anchor) throw new Error('请先选中同一段正文里的文字');
        showThread(anchor);
        document.getSelection()?.removeAllRanges();
        $('note-reply').focus({preventScroll:true});
    }

    function openMarked(mark) {
        if (!shownWork) return;
        const ids = new Set(mark.dataset.annotations.split(' '));
        const notes = (shownWork.work.annotations || []).filter(item => ids.has(item.id));
        if (notes.length) showThread(notes[0].anchor, notes, shownWork.archived, '', mark);
    }

    function mount(onError) {
        $('body').addEventListener('click', event => {
            const mark = event.target.closest('[data-annotations]');
            if (mark && document.getSelection()?.isCollapsed) openMarked(mark);
        });
        $('body').addEventListener('keydown', event => {
            if (!['Enter',' '].includes(event.key) || !event.target.dataset.annotations) return;
            event.preventDefault();
            openMarked(event.target);
        });
        document.addEventListener('selectionchange', () => {
            const inReader = $('main').closest('.screen').dataset.theaterPage === 'reader';
            $('new-note').hidden = !inReader || !shownWork || shownWork.archived || !anchorFromSelection();
        });
        $('open-note-compose').addEventListener('click', () => {
            $('open-note-compose').hidden = true;
            $('note-compose').hidden = false;
            $('note-reply').focus();
        });
        $('new-note').addEventListener('pointerdown', event => event.preventDefault());
        $('new-note').addEventListener('click', () => {
            try { openSelected(); } catch (error) { onError(error.message); }
        });
        $('close-thread').addEventListener('click', closeThread);
    }

    function preview(body, format) { $('body').replaceChildren(fragment(body, format)); }

    function exportHtml(body, format) {
        const main = document.createElement('main');
        main.append(fragment(body, format));
        return '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">' +
            '<title>小剧场</title><style>main{max-width:740px;margin:2rem auto;padding:0 1rem;line-height:1.8;white-space:pre-wrap}td,th{border:1px solid #aaa;padding:.3em}</style>' +
            main.outerHTML;
    }

    return { render, mount, preview, close: closeThread, textBlocks, anchorFor, locate, exportHtml, selected: () => selectedAnchor,
        currentRevision: () => shownWork?.revision };
})();
