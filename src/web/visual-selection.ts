import { bindSubmitShortcut } from "./submit-shortcut";
import type { AnnotationThread, AnnotationUiController } from './annotations-ui';
import { iconSvg } from './icons';
import { regionLayer, visualMatches, elementRegion, elementTarget, coveredTargets, targetsRegion } from './visual-regions';
import { captureVisual } from './visual-capture';
import { validateRegion, type Region } from '../core/visual-anchor';
import type { AnnotationAnchor } from '../core/annotation-ledger';
export type VisualSelectionOptions = {
    createDrawer: (root: HTMLElement, onOpenChange: (open: boolean) => void) => AnnotationUiController;
    threads: () => readonly AnnotationThread[];
    prepare: () => Promise<AnnotationAnchor>;
    isCurrent?: () => boolean;
    /** `redraw` replaces the opened thread's region; otherwise the selection starts a new thread. */
    save: (anchor: AnnotationAnchor, png: string, body: string, operationId: string, redraw: boolean) => Promise<void>;
    thread?: {
        id: string;
        body: string;
        anchor: AnnotationAnchor;
    };
    redraw?: boolean;
    startSelecting?: boolean;
    currentSource?: string;
    isThreadVisible?: () => boolean;
    regions?: () => {threadId: string; anchor: AnnotationAnchor; label: string; open: () => void}[];
};
/** Mermaid and Pele groups that make sense to comment on as a whole. */
const SNAP_TARGETS = '.pele-node, .pele-edge-label, .pele-cluster-label, .pele-cluster, g.node, g.edgeLabel, g.cluster, .actor, .messageText, .note, .task, [data-id]';
const SNAP_MARKS = 'rect, circle, ellipse, polygon';
/** The pointer loop only maps coordinates and paints an SVG rectangle. */
export function installVisualSelection(dialog: HTMLDialogElement, controls: HTMLElement, stage: HTMLElement, source: SVGSVGElement | HTMLImageElement, options: VisualSelectionOptions) {
    const threadPanel = document.createElement('div');
    threadPanel.className = 'wm-visual-drawer';
    dialog.append(threadPanel);
    const drawer = options.createDrawer(threadPanel, open => {
        dialog.classList.toggle('has-visual-threads', open);
    });
    const showThread = (id: string) => {
        drawer.setRailOpen(true);
        drawer.openThread(id);
    };
    const refreshThread = () => {
        const threads = options.threads();
        drawer.setState({threads: [...threads]});
        if (!threads.length) drawer.setRailOpen(false);
    };
    let regionDisplay: ReturnType<typeof regionLayer> | undefined;
    let regionGeneration = 0;
    const refreshRegions = async () => {
        const generation = ++regionGeneration;
        const entries = options.regions?.() ?? [];
        const matches = await Promise.all(entries.map(e => visualMatches(source, e.anchor, options.currentSource).catch(() => false)));
        if (generation !== regionGeneration) return;
        regionDisplay?.remove();
        regionDisplay = regionLayer(source, stage, entries.filter((_, i) => matches[i]).map(entry => ({...entry, open: () => showThread(entry.threadId)})));
    };
    void refreshRegions();
    document.addEventListener('wm-visual-threads', refreshRegions);
    refreshThread();
    if (options.thread) showThread(options.thread.id);
    dialog.addEventListener('wm-show-thread', () => { refreshThread(); if (options.thread) showThread(options.thread.id); });
    document.addEventListener('wm-visual-threads', refreshThread);
    const repaintThread = () => requestAnimationFrame(paint);
    document.addEventListener('wm-visual-threads', repaintThread);
    const select = document.createElement('button');
    select.type = 'button';
    select.className = 'wm-button wm-button-secondary wm-region-select';
    select.innerHTML = iconSvg('message-square') + 'Comment';
    select.setAttribute('aria-label', 'Comment');
    select.disabled = true;
    const status = document.createElement('span');
    status.setAttribute('role', 'status');
    status.className = 'wm-visual-status';
    status.textContent = 'Checking capture…';
    const actions = document.createElement('div');
    actions.className = 'wm-visual-actions';
    actions.append(select, status);
    controls.insertBefore(actions, controls.lastElementChild);
    const overlay = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    overlay.classList.add('wm-region-overlay');
    overlay.setAttribute('viewBox', '0 0 1 1');
    overlay.setAttribute('preserveAspectRatio', 'none');
    const rect = document.createElementNS(overlay.namespaceURI, 'rect');
    rect.setAttribute('vector-effect', 'non-scaling-stroke');
    overlay.append(rect);
    stage.append(overlay);
    let active = false, disposed = false, start: {
        x: number;
        y: number;
    } | null = null, pointer: number | null = null, region: Region | null = null, frame = 0, composer: HTMLElement | null = null, saving = false;
    let savedCurrent = false;
    // A viewer opened from a thread still offers new comments; it redraws only a stale or requested region.
    let redrawing = false;
    const setRedrawing = (value: boolean) => {
        redrawing = value;
        select.hidden = false;
        select.innerHTML = iconSvg(value ? 'scan' : 'message-square') + (value ? 'Redraw selection' : 'Comment');
        select.setAttribute('aria-label', value ? 'Redraw selection' : 'Comment');
    };
    let snapped: string | undefined;
    let capture: Awaited<ReturnType<typeof captureVisual>> | undefined, anchor: AnnotationAnchor | undefined;
    function align() {
        const b = source.getBoundingClientRect(), s = stage.getBoundingClientRect();
        Object.assign(overlay.style, { left: `${b.left - s.left}px`, top: `${b.top - s.top}px`, width: `${b.width}px`, height: `${b.height}px` });
    }
    function paint() {
        frame = 0;
        align();
        const bounds = overlay.getBoundingClientRect();
        const radius = active ? 0 : 4 * (Number(getComputedStyle(dialog).getPropertyValue('--wm-ui-scale')) || 1);
        rect.setAttribute('rx', String(bounds.width ? radius / bounds.width : 0));
        rect.setAttribute('ry', String(bounds.height ? radius / bounds.height : 0));
        const visible = options.isThreadVisible?.() !== false;
        rect.setAttribute('visibility', region && visible ? 'visible' : 'hidden');
        if (!visible && redrawing) { status.textContent = ''; select.hidden = true; }
        if (region)
            for (const [k, v] of Object.entries(region))
                rect.setAttribute(k, String(v));
    }
    function setActive(value: boolean) {
        active = value;
        dialog.classList.toggle('is-selecting-region', value);
        select.classList.toggle('is-active', value);
        select.setAttribute('aria-pressed', String(value));
        overlay.style.pointerEvents = value ? 'auto' : 'none';
        overlay.style.cursor = value ? 'crosshair' : '';
        status.textContent = value ? (source instanceof SVGSVGElement ? 'tap an element or draw a region, [esc] to cancel' : 'select a region, or [esc] to cancel') : '';
        paint();
    }
    function cancel() {
        if (saving)
            return;
        start = null;
        if (pointer !== null && overlay.hasPointerCapture(pointer))
            overlay.releasePointerCapture(pointer);
        pointer = null;
        const saved = options.thread?.anchor.visual;
        region = null;
        composer?.remove();
        composer = null;
        setActive(false);
        if (saved)
            status.textContent = savedCurrent ? 'Selected region' : 'Region from an earlier version';
        paint();
    }
    async function begin() {
        if (active || composer) {
            cancel();
            return;
        }
        select.disabled = true;
        try {
            if (options.isCurrent?.() === false) throw new Error("The visual changed. Reopen it and select again.");
        anchor = await options.prepare();
            await Promise.all(dialog.getAnimations().map(animation => animation.finished.catch(() => {})));
            capture = await captureVisual(source);
            if (disposed)
                return;
            setActive(true);
        }
        catch (e) {
            status.textContent = (e as Error).message;
        }
        finally {
            select.disabled = false;
        }
    }
    const point = (event: PointerEvent) => {
        if (source instanceof SVGSVGElement) {
            const ctm = source.getScreenCTM();
            if (!ctm)
                throw Error('Diagram transform unavailable.');
            const p = new DOMPoint(event.clientX, event.clientY).matrixTransform(ctm.inverse()), b = source.viewBox.baseVal;
            return { x: Math.max(0, Math.min(1, (p.x - b.x) / b.width)), y: Math.max(0, Math.min(1, (p.y - b.y) / b.height)) };
        }
        const b = source.getBoundingClientRect();
        return { x: Math.max(0, Math.min(1, (event.clientX - b.left) / b.width)), y: Math.max(0, Math.min(1, (event.clientY - b.top) / b.height)) };
    };
    /** A tap on a diagram element selects its box; drawing remains available everywhere. */
    function snapRegion(e: PointerEvent): Region | null {
        snapped = undefined;
        if (!(source instanceof SVGSVGElement))
            return null;
        const hit = document.elementsFromPoint(e.clientX, e.clientY).find(el => el !== source && source.contains(el));
        const named = hit?.closest(SNAP_TARGETS);
        // Charts without element groups (bars, dots, labels) snap to the tapped mark itself.
        const element = named && source.contains(named) ? named : hit?.closest('text') ?? (hit?.matches(SNAP_MARKS) ? hit : null);
        if (!element)
            return null;
        const box = elementRegion(source, element);
        // Backgrounds and plot areas are not marks.
        if (!named && box && box.width * box.height > .25)
            return null;
        if (box)
            snapped = elementTarget(element);
        return box;
    }
    function hover(e: PointerEvent) {
        if (!active || start || saving || e.pointerType === 'touch')
            return;
        region = snapRegion(e);
        rect.classList.toggle('is-candidate', Boolean(region));
        if (!frame)
            frame = requestAnimationFrame(paint);
    }
    function move(e: PointerEvent) {
        if (!start || e.pointerId !== pointer)
            return hover(e);
        rect.classList.remove('is-candidate');
        snapped = undefined;
        const p = point(e);
        region = { x: Math.min(start.x, p.x), y: Math.min(start.y, p.y), width: Math.abs(start.x - p.x), height: Math.abs(start.y - p.y) };
        if (!frame)
            frame = requestAnimationFrame(paint);
    }
    async function submit(body: string, operationId: string) {
        if (!region || !capture || !anchor)
            return;
        if (options.isCurrent?.() === false) throw new Error("The visual changed. Reopen it and select again.");
        const latest = await captureVisual(source);
        if (latest.layoutRevision !== capture.layoutRevision)
            throw Error('The visual changed. Cancel and select a new region.');
        const { targets: _previous, targetBox: _previousBox, ...visual } = anchor.visual!;
        const targets = snapped ? [snapped] : source instanceof SVGSVGElement ? coveredTargets(source, region) : undefined;
        const drawnBox = !snapped && targets && source instanceof SVGSVGElement ? targetsRegion(source, targets) ?? undefined : undefined;
        const nextAnchor = { ...anchor, visual: { ...visual, width: capture.width, height: capture.height, evidence: capture.evidence, layoutRevision: capture.layoutRevision, ...(capture.viewBox ? { viewBox: capture.viewBox } : {}), region: validateRegion(region), ...(targets ? { targets } : {}), ...(drawnBox ? { targetBox: drawnBox } : {}) } };
        await options.save(nextAnchor, capture.png, body, operationId, redrawing);
        if (redrawing && options.thread) {
            options.thread = { ...options.thread, anchor: nextAnchor };
            savedCurrent = true;
            setRedrawing(false);
        }
    }
    function compose() {
        const form = document.createElement('form');
        form.className = 'wm-comment-popover wm-annotation-form wm-region-composer';
        composer = form;
        const text = document.createElement('textarea');
        text.className = 'wm-annotation-textarea';
        text.rows = 3;
        text.setAttribute('aria-label', redrawing ? 'Replacement region' : 'Comment');
        text.placeholder = 'Comment on this region';
        text.required = !redrawing;
        const error = document.createElement('div');
        error.setAttribute('role', 'status');
        const save = document.createElement('button');
        save.type = 'submit';
        save.textContent = redrawing ? 'Save selection' : 'Comment';
        save.className = 'wm-button wm-button-primary';
        if (!redrawing) bindSubmitShortcut(text, save);
        const discard = document.createElement('button');
        discard.type = 'button';
        discard.className = 'wm-button wm-button-secondary';
        discard.textContent = 'Cancel';
        discard.onclick = cancel;
        const actions = document.createElement('div');
        actions.className = 'wm-annotation-actions';
        actions.append(discard, save);
        if (!redrawing)
            form.append(text);
        form.append(error, actions);
        dialog.append(form);
        const operationId = crypto.randomUUID();
        form.onsubmit = async (e) => {
            e.preventDefault();
            saving = true;
            save.disabled = discard.disabled = true;
            try {
                await submit(text.value.trim(), operationId);
                saving = false;
                cancel();
                paint();
                status.textContent = 'Saved';
            }
            catch (e) {
                error.textContent = (e as Error).message;
            }
            finally {
                saving = false;
                save.disabled = discard.disabled = false;
            }
        };
        if (redrawing)
            form.requestSubmit();
        else
            text.focus();
    }
    overlay.addEventListener('pointerdown', e => {
        if (!active || saving || e.button !== 0)
            return;
        e.preventDefault();
        start = point(e);
        pointer = e.pointerId;
        overlay.setPointerCapture(pointer);
        region = null;
    });
    overlay.addEventListener('pointermove', move);
    overlay.addEventListener('pointerleave', () => {
        if (start || !rect.classList.contains('is-candidate'))
            return;
        rect.classList.remove('is-candidate');
        region = null;
        paint();
    });
    overlay.addEventListener('pointerup', e => {
        if (!start || e.pointerId !== pointer)
            return;
        const tap = region === null || (region.width * overlay.getBoundingClientRect().width < 6 && region.height * overlay.getBoundingClientRect().height < 6);
        if (tap)
            region = snapRegion(e);
        else
            move(e);
        rect.classList.remove('is-candidate');
        start = null;
        overlay.releasePointerCapture(e.pointerId);
        pointer = null;
        paint();
        if (!region || region.width <= 0 || region.height <= 0) {
            region = null;
            paint();
            return;
        }
        setActive(false);
        compose();
    });
    overlay.addEventListener('pointercancel', () => {
        start = null;
        region = null;
        pointer = null;
        paint();
    });
    select.onclick = () => void begin();
    dialog.addEventListener("wm-redraw", () => { if (options.thread) setRedrawing(true); void begin(); });
    dialog.addEventListener('cancel', e => {
        if (active || composer || saving) {
            e.preventDefault();
            cancel();
        }
    });
    const cancelGesture = () => {
        requestAnimationFrame(() => { paint(); regionDisplay?.align(); });
        if (start) {
            start = null;
            region = null;
            if (pointer !== null && overlay.hasPointerCapture(pointer))
                overlay.releasePointerCapture(pointer);
            pointer = null;
            paint();
        }
    };
    dialog.addEventListener('wm-visual-transform', cancelGesture);
    const resize = new ResizeObserver(() => {
        cancelGesture();
        paint();
    });
    resize.observe(source);
    void captureVisual(source).then(async c => {
        if (disposed)
            return;
        capture = c;
        select.disabled = false;
        status.textContent = '';
        const saved = options.thread?.anchor.visual;
        if (saved) {
            const current = await visualMatches(source, options.thread!.anchor, options.currentSource);
            if (disposed) return;
            savedCurrent = current;
            status.textContent = current ? 'Selected region' : 'Region from an earlier version';
            if (current) {
                paint();
            }
            setRedrawing(!current);
        }
        if (options.startSelecting || (options.redraw && !savedCurrent))
            void begin();
    }).catch(e => {
        status.textContent = (e as Error).message;
    });
    return () => {
        disposed = true;
        drawer.destroy();
        threadPanel.remove();
        regionGeneration++;
        regionDisplay?.remove();
        document.removeEventListener('wm-visual-threads', refreshRegions);
        document.removeEventListener('wm-visual-threads', refreshThread);
        document.removeEventListener('wm-visual-threads', repaintThread);
        resize.disconnect();
        cancelAnimationFrame(frame);
    };
}
export function historicalVisual(anchor: AnnotationAnchor, url: string): HTMLElement {
    const holder = document.createElement('div');
    holder.className = 'wm-historical-visual';
    const image = document.createElement('img');
    image.src = url;
    image.alt = 'Saved visual selection';
    image.style.width = '100%';
    image.style.display = 'block';
    const overlay = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    overlay.setAttribute('viewBox', '0 0 1 1');
    overlay.setAttribute('preserveAspectRatio', 'none');
    const rectangle = document.createElementNS(overlay.namespaceURI, 'rect');
    for (const [key, value] of Object.entries(anchor.visual!.region))
        rectangle.setAttribute(key, String(value));
    rectangle.setAttribute('vector-effect', 'non-scaling-stroke');
    overlay.append(rectangle);
    holder.append(image, overlay);
    return holder;
}
