type ModalSession = {
  keepOnRouteChange?: boolean;
  onClose?: () => void;
};

const sessions = new Map<HTMLDialogElement, ModalSession>();
const watched = new WeakSet<HTMLDialogElement>();
const notices = new WeakMap<HTMLDialogElement, ReturnType<typeof inlineNotice>>();

function finishModal(dialog: HTMLDialogElement): void {
  const session = sessions.get(dialog);
  if (!session) return;
  sessions.delete(dialog);
  notices.get(dialog)?.reset();
  session.onClose?.();
}

export function openModal(dialog: HTMLDialogElement, session: ModalSession = {}): void {
  if (dialog.open) return;
  finishModal(dialog);
  if (!watched.has(dialog)) {
    watched.add(dialog);
    dialog.addEventListener("close", () => {
      if (!dialog.open) finishModal(dialog);
    });
  }
  dialog.showModal();
  sessions.set(dialog, session);
}

export function closeModal(dialog: HTMLDialogElement): void {
  if (dialog.open) dialog.close();
  finishModal(dialog);
}

export function closeRouteModals(): void {
  for (const [dialog, session] of [...sessions].reverse()) {
    if (!session.keepOnRouteChange) closeModal(dialog);
  }
}

function canScroll(target: EventTarget | null, modal: HTMLDialogElement, dx: number, dy: number): boolean {
  let element = target instanceof Element ? target : null;
  if (!element || !modal.contains(element)) return false;
  const vertical = Math.abs(dy) >= Math.abs(dx);
  const delta = vertical ? dy : dx;
  for (; element; element = element.parentElement) {
    const style = getComputedStyle(element);
    const overflow = vertical ? style.overflowY : style.overflowX;
    const top = vertical ? element.scrollTop : element.scrollLeft;
    const extent = vertical ? element.scrollHeight - element.clientHeight : element.scrollWidth - element.clientWidth;
    const rtl = !vertical && style.direction === "rtl";
    const min = rtl ? -extent : 0;
    const max = rtl ? 0 : extent;
    if (/^(auto|scroll)$/.test(overflow) && (delta < 0 ? top > min + 0.5 : top < max - 0.5)) return true;
    if (element === modal) break;
  }
  return false;
}

function insideBox(dialog: HTMLDialogElement, x: number, y: number): boolean {
  const box = dialog.getBoundingClientRect();
  return x >= box.left && x <= box.right && y >= box.top && y <= box.bottom;
}

export function initializeModalUI(): void {
  const topModal = () => [...sessions.keys()].reverse().find(dialog => dialog.isConnected && dialog.open);
  const observer = new MutationObserver(() => {
    for (const dialog of sessions.keys()) {
      if (!dialog.isConnected || !dialog.open) closeModal(dialog);
    }
  });
  observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["open"] });

  document.addEventListener("wheel", event => {
    const modal = topModal();
    if (!modal || event.ctrlKey) return;
    if (!insideBox(modal, event.clientX, event.clientY) || !canScroll(event.target, modal, event.deltaX, event.deltaY)) {
      event.preventDefault();
      event.stopImmediatePropagation();
    }
  }, { capture: true, passive: false });

  let touch: { x: number; y: number; modal?: HTMLDialogElement } | undefined;
  document.addEventListener("touchstart", event => {
    const point = event.touches.length === 1 ? event.touches[0] : undefined;
    touch = point && { x: point.clientX, y: point.clientY, modal: topModal() };
  }, { capture: true, passive: true });
  document.addEventListener("touchmove", event => {
    const modal = topModal();
    const point = event.touches.length === 1 ? event.touches[0] : undefined;
    if (!modal || !point) return;
    if (!touch || touch.modal !== modal || !insideBox(modal, touch.x, touch.y)
      || !canScroll(event.target, modal, touch.x - point.clientX, touch.y - point.clientY)) {
      event.preventDefault();
      event.stopImmediatePropagation();
    }
    touch = { x: point.clientX, y: point.clientY, modal };
  }, { capture: true, passive: false });

  // Native modal inertness makes backdrop pointer events target the dialog itself.
  let backdrop: HTMLDialogElement | undefined;
  document.addEventListener("pointerdown", event => {
    const modal = topModal();
    backdrop = modal && event.button === 0 && event.target === modal
      && !insideBox(modal, event.clientX, event.clientY) ? modal : undefined;
  });
  document.addEventListener("pointerup", event => {
    const modal = topModal();
    const dismiss = modal && backdrop === modal && event.target === modal
      && !insideBox(modal, event.clientX, event.clientY);
    backdrop = undefined;
    if (!dismiss) return;
    if (modal.dispatchEvent(new Event("cancel", { cancelable: true }))) closeModal(modal);
  });
  document.addEventListener("pointercancel", () => { backdrop = undefined; });
}

type NoticeTone = "ok" | "info" | "error";
const NOTICE_TIME_MS = 10_000;
const NOTICE_MOTION_MS = 240;

export function inlineNotice(region: HTMLElement) {
  const doc = region.ownerDocument ?? document;
  const content = doc.createElement("span");
  const text = doc.createElement("span");
  const dismiss = doc.createElement("button");
  region.classList.add("inline-notice");
  region.removeAttribute("role");
  region.removeAttribute("aria-live");
  content.className = "inline-notice-content";
  text.setAttribute("role", "status");
  dismiss.type = "button";
  dismiss.className = "inline-notice-close";
  dismiss.textContent = "×";
  dismiss.setAttribute("aria-label", "关闭提示");
  content.append(text, dismiss);
  region.replaceChildren(content);

  let timer: ReturnType<typeof setTimeout> | undefined;
  let frame: number | undefined;
  let animation: Animation | undefined;
  let sizeObserver: ResizeObserver | undefined;
  let visible = false;
  let targetHeight = 0;

  function clearTimer(): void {
    clearTimeout(timer);
    if (frame !== undefined) cancelAnimationFrame(frame);
    frame = undefined;
  }

  function layout(height: number, opacity: number): void {
    const fromHeight = region.getBoundingClientRect?.().height ?? 0;
    const fromOpacity = animation ? getComputedStyle(region).opacity : undefined;
    animation?.cancel();
    animation = undefined;
    region.style.height = `${height}px`;
    region.style.opacity = String(opacity);
    if (!region.animate || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    if (fromHeight === height && (fromOpacity === undefined || +fromOpacity === opacity)) return;
    const motion = region.animate([
      { height: `${fromHeight}px`, opacity: fromOpacity ?? (fromHeight ? 1 : 0) },
      { height: `${height}px`, opacity },
    ], { duration: NOTICE_MOTION_MS, easing: "ease" });
    animation = motion;
    motion.onfinish = () => {
      if (animation !== motion) return;
      animation = undefined;
      if (!visible) {
        text.textContent = "";
        delete region.dataset.tone;
      }
    };
  }

  function reset(): void {
    clearTimer();
    animation?.cancel();
    animation = undefined;
    sizeObserver?.disconnect();
    visible = false;
    targetHeight = 0;
    content.inert = true;
    region.style.height = "0px";
    region.style.opacity = "0";
    text.textContent = "";
    delete region.dataset.tone;
  }

  function hide(): void {
    clearTimer();
    if (!visible) return;
    visible = false;
    targetHeight = 0;
    sizeObserver?.disconnect();
    content.inert = true;
    layout(0, 0);
    if (!animation) {
      text.textContent = "";
      delete region.dataset.tone;
    }
  }
  dismiss.addEventListener("click", hide);
  reset();

  return {
    reset,
    show(message: string, tone: NoticeTone = "info", temporary = tone === "ok"): void {
      if (!message) { hide(); return; }
      clearTimer();
      visible = true;
      region.dataset.tone = tone;
      text.textContent = message;
      dismiss.hidden = !temporary;
      content.inert = false;
      const fit = () => {
        if (!visible) return;
        const height = content.getBoundingClientRect?.().height ?? 0;
        if (height !== targetHeight) {
          targetHeight = height;
          layout(height, 1);
        }
      };
      fit();
      if (typeof ResizeObserver === "function") {
        sizeObserver ??= new ResizeObserver(fit);
        sizeObserver.observe(content);
      }
      if (temporary) {
        const start = () => { frame = undefined; timer = setTimeout(hide, NOTICE_TIME_MS); };
        if (typeof requestAnimationFrame === "function") frame = requestAnimationFrame(start);
        else start();
      }
    },
  };
}

export function modalNotice(dialog: HTMLDialogElement, region: HTMLElement) {
  const notice = inlineNotice(region);
  notices.set(dialog, notice);
  return {
    reset: notice.reset,
    show: notice.show,
    // Capture the operation's dialog instance before awaiting its result.
    capture() {
      const session = sessions.get(dialog);
      const active = () => session !== undefined && sessions.get(dialog) === session
        && dialog.open && dialog.isConnected !== false;
      return { active, show: (...args: Parameters<typeof notice.show>) => {
        if (active()) notice.show(...args);
      } };
    },
  };
}

export {
  copyPlainText,
  createAttrTag,
  createCollapsiblePayload,
  createStatusTag,
  createThinBar,
  type PayloadPanelOptions,
  type StatusTagTone,
} from "./ui-primitives.js";
