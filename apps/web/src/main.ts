import { initManagement } from "./management-ui.js";
import { formatModelError, noModelResponseMessage } from "./model-errors.js";
import { classifyModelName, isCompactModel } from "./model-classification.js";
import { initializeConversationUI } from "./conversation-ui.js";
import { initializePeopleUI } from "./people-ui.js";
import { initializeContextLibraryUI } from "./context-library-ui.js";
import { initializeMemoryUI } from "./memory-ui.js";
import { initializeLifecycleUI } from "./lifecycle-ui.js";
import { createStarcoreStoragePermissionsPanel, initializeStorageUI } from "./storage-ui.js";
import { initializeSandboxUI } from "./sandbox-ui.js";
import { initializeSandboxSchedulerUI } from "./sandbox-scheduler-ui.js";
import { initializeFlowBoard } from "./flow-board.js";
import { categoryForNavigation, deferredNavigationOrigin, usesRootPageTransition, waitsForExtensionRoutes } from "./navigation-transition.js";
import { createNavigationDiagnostics } from "./navigation-diagnostics.js";

import { closeModal, closeRouteModals, initializeModalUI, modalNotice, openModal } from "./modal-ui.js";

initializeModalUI();

interface HealthResponse {
  status: "ok";
  service: string;
  version: string;
  startedAt: string;
  uptimeMs: number;
  checkedAt: string;
}

function getElement<T extends HTMLElement>(id: string): T {
  const element = document.getElementById(id);
  if (!element) throw new Error(`缺少页面元素 #${id}`);
  return element as T;
}

const refreshButton = getElement<HTMLButtonElement>("refresh-button");
const contextHeaderActions = document.getElementById("context-header-actions");
const memoryHeaderActions = document.getElementById("memory-header-actions");
const lifecycleHeaderActions = document.getElementById("lifecycle-header-actions");
const storageHeaderActions = document.getElementById("storage-header-actions");
const sandboxHeaderActions = document.getElementById("sandbox-header-actions");
const sandboxSchedulerHeaderActions = document.getElementById("sandbox-scheduler-header-actions");
const statusLabel = getElement<HTMLElement>("connection-label");
const statusDot = getElement<HTMLElement>("connection-dot");
const serverVersion = getElement<HTMLElement>("server-version");
const serverUptime = getElement<HTMLElement>("server-uptime");
const lastChecked = getElement<HTMLElement>("last-checked");
const refreshLabel = getElement<HTMLElement>("refresh-label");
const themeSelect = getElement<HTMLSelectElement>("theme-select");
const setupThemeSelect = getElement<HTMLSelectElement>("setup-theme-select");
const mainStatus = getElement<HTMLElement>("main-status");
const statusDescription = getElement<HTMLElement>("status-description");

type MenuPage = { label: string; path: string };
type MenuGroup = { label: string; id: string; children: MenuPage[] };
type MenuCategory = { label: string; items: (MenuPage | MenuGroup)[] };
const menu: MenuCategory[] = [
  { label: "概览", items: [{ label: "运行概况", path: "/overview/status" }] },
  {
    label: "模型",
    items: [
      { label: "模型服务", id: "model-service", children: [
        { label: "模型服务首页", path: "/model/service" },
        { label: "当前配置", path: "/model/service/config" },
        { label: "连接测试", path: "/model/service/test" },
      ] },
      { label: "模型对话", path: "/model/chat" },
      { label: "可视化流程", path: "/model/flow" },
      { label: "全局上下文", path: "/model/context" },
      { label: "记忆", path: "/model/memory" },
      { label: "生命周期", path: "/model/lifecycle" },
      { label: "存储", path: "/model/storage" },
      { label: "沙盒", id: "sandbox", children: [
        { label: "沙盒运行时", path: "/model/sandbox" },
        { label: "调度管理", path: "/model/sandbox/scheduler" },
      ] },
      { label: "日志", path: "/model/logs" },
    ],
  },
  { label: "人物与群组", items: [{ label: "人物", path: "/model/people" }, { label: "群组", path: "/model/groups" }] },
  { label: "星核", items: [{ label: "星核中心", path: "/extensions/installed" }] },
  { label: "配置", items: [{ label: "基本设置", path: "/settings/general" }, { label: "服务设置", path: "/settings/server" }, { label: "软件更新", path: "/settings/update" }, { label: "备份与恢复", path: "/settings/backups" }, { label: "星尘提示词", path: "/settings/agent" }] },
];
// Resolve the owner by route, so inserting a navigation category cannot change
// the transition between the starcore list and its dynamically registered pages.
const extensionCategory = categoryForNavigation(menu, "/extensions/installed", false)!;
const overviewCategory = categoryForNavigation(menu, "/overview/status", false)!;
const pageDescriptions: Record<string, string> = {
  "/overview/status": "一览服务状态，从这里开始你的工作。",
  "/model/service": "配置、测试和使用你的模型服务。",
  "/model/chat": "与当前模型对话，记录你的想法。",
  "/model/people": "查看 Stardust 已观察到的人物及其平台身份。",
  "/model/groups": "查看已观察的群组和 平台资料。",
  "/model/flow": "查看星尘当前的渠道、上下文与工具关系。",
  "/settings/agent": "设置星尘在各渠道共享的主体提示词。",
  "/model/context": "查看各渠道的短期活跃记录与长期上下文状态。",
  "/model/memory": "查看星尘从经历中沉淀的长期认知、人物印象与定期反思任务。",
  "/model/lifecycle": "查看与管理各星核注册的持久化定时任务、主 Agent 唤起状态与执行诊断。",
  "/model/storage": "管理持久资源目录、文件系统与配额占用、星核访问权限及未来沙盒只读挂载计划。",
  "/model/sandbox": "独立、持久化的 Linux 执行环境。",
  "/model/sandbox/scheduler": "查看与管理运行槽位、实例状态、环境内存压力、调度策略与请求队列。",
  "/model/service/config": "连接模型，调整请求方式与访问凭证。",
  "/model/service/test": "确认当前模型配置可以正常响应。",
  "/model/logs": "观察服务、模型与扩展的实时运行记录。",
  "/extensions/installed": "管理消息渠道与扩展能力模块的装载、接入凭据及运行连接。",
  "/settings/general": "查看当前工作空间的基本信息。",
  "/settings/server": "查看当前服务的连接信息。",
  "/settings/update": "检查已发布的软件包和本地历史版本。",
  "/settings/backups": "创建、下载或恢复 Stardust 数据备份。",
};
const dynamicDescriptions = new Map<string, string>();
const dynamicEyebrows = new Map<string, string>();
const primaryNav = getElement<HTMLElement>("primary-nav");
const secondaryNav = getElement<HTMLElement>("secondary-nav");
const sidebar = document.querySelector<HTMLElement>(".sidebar")!;
const menuToggle = getElement<HTMLButtonElement>("menu-toggle");
const pageEyebrow = getElement<HTMLElement>("page-eyebrow");
let pageTitle = getElement<HTMLElement>("page-title");
const pageDescription = getElement<HTMLElement>("page-description");
const pageHeading = document.querySelector<HTMLElement>(".page-heading")!;
const headingCopy = document.querySelector<HTMLElement>(".heading-copy")!;
const pageTitleBlock = document.createElement("div");
pageTitleBlock.className = "page-title-block";
pageTitleBlock.append(pageTitle);
headingCopy.insertBefore(pageTitleBlock, pageDescription);
const sidebarHeading = getElement<HTMLElement>("sidebar-heading");
const menuToggleLabel = getElement<HTMLElement>("menu-toggle-label");
const pageStage = getElement<HTMLElement>("page-stage");
const spaceOuter = document.createElement("div");
spaceOuter.className = "space-outer";
const spaceShell = document.createElement("div");
spaceShell.className = "space-shell";
pageHeading.before(spaceOuter);
spaceOuter.append(spaceShell);
spaceShell.append(pageHeading, pageStage);
let ancestorTitles: HTMLAnchorElement[] = [];
const spaceTitleResize = new ResizeObserver(updateSpaceTitleOffsets);
const navPages = Array.from(document.querySelectorAll<HTMLElement>(".nav-page"));
const extensionRoutes = new Map<string, { page: MenuPage; section: HTMLElement; owner: string; parentPath?: string }>();
let extensionsResolved = false;
const expanded = new Set<string>();
const lastVisited = new Map<string, string>();
const routeStates = new Map<string, { scrollX: number; scrollY: number; sidebarScrollTop: number; focus?: HTMLElement }>();
const primaryIndicator = document.createElement("span");
primaryIndicator.className = "primary-indicator";
primaryIndicator.setAttribute("aria-hidden", "true");
const secondaryIndicator = document.createElement("span");
secondaryIndicator.className = "secondary-indicator";
secondaryIndicator.setAttribute("aria-hidden", "true");
const primaryLinks = new Map<MenuCategory, HTMLAnchorElement>();
const spaceCardSelector = ".workspace-card, .space-card, .extension-card, .extension-page-link";
let currentTitle = "运行概况";
let webTitle = "Stardust";
let currentPath = "";
let activeCategory: MenuCategory | null = null;
let pendingNavigationOrigin: "click" | null = null;
let pendingSidebarTarget: string | undefined;
let pendingNavigationTitleSource: (MovingTitle & { path: string }) | undefined;
let pendingNavigationCardBorder: { path: string; rect: DOMRect; borderWidth: string; borderColor: string } | undefined;
const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)");
const navigationDebug = createNavigationDiagnostics(
  () => { try { return localStorage.getItem("stardust.navigation.debug") === "1"; } catch { return false; } },
  (event, data) => console.info("[stardust-navigation]", event, data),
  () => performance.now(),
);
function debugRect(rect: DOMRect) { return { x:rect.x, y:rect.y, width:rect.width, height:rect.height }; }
function debugLayout(element: HTMLElement) {
  const style=getComputedStyle(element);
  return { rect:debugRect(element.getBoundingClientRect()), position:style.position, overflow:style.overflow, transform:style.transform, transformOrigin:style.transformOrigin, opacity:style.opacity, zIndex:style.zIndex, transition:style.transition };
}
// Shared titles, frames and surfaces finish together; only return stacks are staggered.
const spaceMotion = {
  duration: 360, sidebar: 420, sibling: 300, stagger: 45, maxStagger: 180,
  easing: "cubic-bezier(.2, .75, .25, 1)", fallEasing: "cubic-bezier(.333, 0, .667, .333)",
};
const titleFlights = new Set<{ animation: Animation; restore: () => void; scrollX: number; scrollY: number }>();
let spaceEnterBorder: { element: HTMLElement; animation: Animation; contentAnimations: Animation[]; scrollX: number; scrollY: number } | undefined;
let spaceExitLayer: HTMLElement | undefined;
let sidebarEnterAnimation: { animation: Animation; scrollX: number; scrollY: number } | undefined;
let rootFrameTransition: { element: HTMLElement; animation: Animation; card?: HTMLElement; scrollX: number; scrollY: number } | undefined;
let rootPageMotion: { incoming: Animation; outgoing: Animation; snapshot: HTMLElement } | undefined;

function captureRootPage(): HTMLElement | undefined {
  if (reducedMotion.matches) { navigationDebug.log("animation-skip",{name:"root-page",reason:"reduced-motion"}); return; }
  const rect = spaceOuter.getBoundingClientRect();
  if (!rect.width || !rect.height) { navigationDebug.log("animation-skip",{name:"root-page",reason:"empty-geometry",outer:debugRect(rect)}); return; }
  const snapshot = spaceOuter.cloneNode(true) as HTMLElement;
  snapshot.inert = true;
  snapshot.setAttribute("aria-hidden", "true");
  // The snapshot is attached to body, outside the main element that supplies
  // these layout variables. Preserve them so its contents do not reflow.
  const sourceStyle = getComputedStyle(spaceOuter);
  for (const property of ["--main-gutter", "--space-sticky-top"]) {
    snapshot.style.setProperty(property, sourceStyle.getPropertyValue(property));
  }
  Object.assign(snapshot.style, {
    position: "fixed", left: `${rect.left}px`, top: `${rect.top}px`,
    width: `${rect.width}px`, height: `${rect.height}px`, margin: "0",
    pointerEvents: "none", zIndex: "10", opacity: sourceStyle.opacity,
  });
  document.body.append(snapshot);
  return snapshot;
}
function clearRootPageMotion(reason = "navigation"): void {
  if (!rootPageMotion) return;
  navigationDebug.log("cleanup", { target:"root-page", reason });
  rootPageMotion.incoming.cancel();
  rootPageMotion.outgoing.cancel();
  rootPageMotion.snapshot.remove();
  rootPageMotion = undefined;
  document.documentElement.classList.remove("is-root-page-transitioning");
}
function animateRootPage(snapshot: HTMLElement, direction: number): void {
  document.documentElement.classList.add("is-root-page-transitioning");
  const distance = 48 * direction;
  const options: KeyframeAnimationOptions = { duration: spaceMotion.sibling, easing: spaceMotion.easing };
  const incoming = spaceOuter.animate([
    { transform: `translateX(${distance}px)`, opacity: 0 },
    { transform: "translateX(0)", opacity: 1 },
  ], options);
  const outgoing = snapshot.animate([
    { transform: "translateX(0)", opacity: snapshot.style.opacity },
    { transform: `translateX(${-distance}px)`, opacity: 0 },
  ], options);
  navigationDebug.watch("root-page-in", incoming, { direction, distance },()=>({connected:spaceOuter.isConnected,layout:debugLayout(spaceOuter)}));
  navigationDebug.watch("root-page-out", outgoing, { direction, distance },()=>({connected:snapshot.isConnected,layout:debugLayout(snapshot)}));
  rootPageMotion = { incoming, outgoing, snapshot };
  void incoming.finished.then(() => {
    if (rootPageMotion?.incoming === incoming) clearRootPageMotion("finished");
  }, () => {});
}

function spaceLevels(path: string): string[] {
  const modelServicePath = "/model/service";
  const extensions = { path: "/extensions/installed", label: "星核中心", icon: "⊞" };
  if (path === modelServicePath || path === "/model/chat" || path === "/model/people" || path === "/model/groups" || path === "/model/flow" || path === "/model/context" || path === "/model/memory" || path === "/model/lifecycle" || path === "/model/storage" || path === "/model/sandbox" || path === "/model/sandbox/scheduler" || path === "/model/logs") return [path];
  if (path === "/model/service/config" || path === "/model/service/test") {
    return [modelServicePath, path];
  }
  if (path === extensions.path) return [extensions.path];
  if (!extensionRoutes.has(path)) return [];
  const levels: string[] = [];
  const visited = new Set<string>();
  let cursor = path;
  while (cursor !== extensions.path && !visited.has(cursor)) {
    visited.add(cursor);
    levels.unshift(cursor);
    const route = extensionRoutes.get(cursor);
    if (!route) break;
    cursor = route.parentPath ?? `/extensions/installed/${route.owner}`;
  }
  if (cursor === extensions.path) levels.unshift(extensions.path);
  return levels;
}
function titleForPath(path: string): string | undefined {
  const extension = extensionRoutes.get(path);
  if (extension) return extension.page.label;
  for (const category of menu) {
    const page = pages(category).find((candidate) => candidate.path === path);
    if (page) return page.label;
  }
}
type MovingTitle = { element: HTMLElement; source: DOMRect; color: string; fontSize: number };
function updateSpaceTitleOffsets(): void {
  const heights = ancestorTitles.map((title) => title.getBoundingClientRect().height);
  let offset = 0;
  ancestorTitles.forEach((title, index) => {
    title.style.setProperty("--space-title-offset", `${offset}px`);
    offset += heights[index] ?? 0;
  });
  pageHeading.style.setProperty("--space-title-offset", `${offset}px`);
}
function renderTitleHierarchy(path: string, previousPath: string, previousTitle: string, clickedTitle?: MovingTitle): { previous?: MovingTitle; entered?: MovingTitle } {
  const levels = spaceLevels(path);
  const ancestors = levels.slice(0, -1);
  let moving: MovingTitle | undefined;
  const stack = document.createDocumentFragment();
  let parent: DocumentFragment | HTMLElement = stack;
  const titles: HTMLAnchorElement[] = [];
  let destination: HTMLAnchorElement | undefined;
  for (const ancestorPath of ancestors) {
    const label = titleForPath(ancestorPath) ?? ancestorPath;
    const frame = document.createElement("a");
    frame.className = "space-ancestor-frame";
    frame.href = `#${ancestorPath}`;
    frame.tabIndex = -1;
    frame.setAttribute("aria-hidden", "true");
    const link = document.createElement("a");
    link.className = "page-title-ancestor";
    link.href = `#${ancestorPath}`;
    link.textContent = label;
    link.setAttribute("aria-label", label);
    if (ancestorPath === previousPath) destination = link;
    const card = document.createElement("div");
    card.className = "space-ancestor-card";
    card.append(frame, link);
    parent.append(card);
    parent = card;
    titles.push(link);
  }
  if (destination && previousTitle) {
    // Capture before removing the old ancestor row, which is part of the title's current position.
    const source = pageTitle.getBoundingClientRect();
    const { color, fontSize } = getComputedStyle(pageTitle);
    pageTitle.textContent = previousTitle;
    pageTitle.id = "";
    pageTitle.removeAttribute("tabindex");
    pageTitle.setAttribute("aria-hidden", "true");
    pageTitle.setAttribute("role", "presentation");
    pageTitle.classList.add("page-title-ancestor-heading");
    const nextTitle = document.createElement("h1");
    nextTitle.id = "page-title"; nextTitle.tabIndex = -1;
    nextTitle.textContent = titleForPath(path) ?? currentTitle;
    pageTitle.replaceWith(nextTitle);
    destination.replaceChildren(pageTitle);
    moving = { element: pageTitle, source, color, fontSize: parseFloat(fontSize) };
    pageTitle = nextTitle;
  } else {
    pageTitle.removeAttribute("aria-label");
    pageTitle.textContent = titleForPath(path) ?? currentTitle;
  }
  if (spaceShell.parentElement !== spaceOuter || titles.length) {
    parent.append(spaceShell);
    spaceOuter.replaceChildren(stack);
  }
  spaceTitleResize.disconnect();
  ancestorTitles = titles;
  for (const title of titles) spaceTitleResize.observe(title);
  updateSpaceTitleOffsets();
  let entered: MovingTitle | undefined;
  if (clickedTitle) {
    const title = titleForPath(path) ?? currentTitle;
    const placeholder = clickedTitle.element.cloneNode(true);
    clickedTitle.element.replaceWith(placeholder);
    clickedTitle.element.textContent = title;
    clickedTitle.element.classList.add("page-title-shared");
    clickedTitle.element.setAttribute("aria-hidden", "true");
    clickedTitle.element.setAttribute("role", "presentation");
    pageTitle.setAttribute("aria-label", title);
    pageTitle.replaceChildren(clickedTitle.element);
    entered = clickedTitle;
  }
  return { previous: moving, entered };
}
function clearTitleFlights(reason = "navigation"): void {
  // Restore synchronously before the next route captures or reparents a title.
  for (const flight of titleFlights) {
    navigationDebug.log("cleanup", { target:"title", reason });
    flight.animation.cancel();
    flight.restore();
  }
}
function animateTitle(moving: MovingTitle | undefined, returning = false): void {
  if (!moving || reducedMotion.matches || moving.source.bottom <= 0 || moving.source.top >= window.innerHeight) { navigationDebug.log("animation-skip", { name:"title", reason:!moving ? "no-source" : reducedMotion.matches ? "reduced-motion" : "source-offscreen", returning }); return; }
  const element = moving.element;
  const placeholder = moving.element.cloneNode(true) as HTMLElement;
  placeholder.classList.add("page-title-shared-placeholder");
  placeholder.setAttribute("aria-hidden", "true");
  moving.element.replaceWith(placeholder);
  const destination = placeholder.getBoundingClientRect();
  if (!destination.width || !destination.height || !moving.source.width || !moving.source.height) {
    navigationDebug.log("animation-skip", { name:"title", reason:"empty-geometry", source:debugRect(moving.source), destination:debugRect(destination), returning });
    placeholder.replaceWith(moving.element);
    return;
  }
  const targetStyle = getComputedStyle(placeholder);
  const originalStyle = moving.element.getAttribute("style");
  moving.element.classList.add("page-title-shared-flight");
  Object.assign(moving.element.style, {
    fontFamily: targetStyle.fontFamily,
    fontSize: targetStyle.fontSize,
    fontWeight: targetStyle.fontWeight,
    fontStyle: targetStyle.fontStyle,
    lineHeight: targetStyle.lineHeight,
    letterSpacing: targetStyle.letterSpacing,
    width: `${destination.width}px`,
    whiteSpace: targetStyle.whiteSpace,
    overflowWrap: targetStyle.overflowWrap,
    color: targetStyle.color,
    left: `${destination.left}px`,
    top: `${destination.top}px`,
    zIndex: returning ? "8" : "1000",
  });
  document.body.append(moving.element);
  const dx = moving.source.left - destination.left, dy = moving.source.top - destination.top;
  // A single scale preserves glyph proportions, including when a long title wraps.
  const scale = moving.fontSize / parseFloat(targetStyle.fontSize);
  const expand = moving.element.animate([
    { transform: `translate(${dx}px, ${dy}px) scale(${scale})`, transformOrigin: "top left", color: moving.color },
    { transform: "translate(0, 0) scale(1)", transformOrigin: "top left", color: targetStyle.color },
  ], { duration: spaceMotion.duration, easing: spaceMotion.easing });
  navigationDebug.watch("title", expand, { returning, source:debugRect(moving.source), destination:debugRect(destination), dx, dy, scale },()=>({connected:element.isConnected,layout:debugLayout(element)}));
  const flight = { animation: expand, restore, scrollX: window.scrollX, scrollY: window.scrollY };
  function restore(): void {
    if (!titleFlights.delete(flight)) return;
    navigationDebug.log("dom-restore", {target:"title",placeholderConnected:placeholder.isConnected,elementConnected:element.isConnected});
    element.classList.remove("page-title-shared-flight");
    if (originalStyle === null) element.removeAttribute("style");
    else element.setAttribute("style", originalStyle);
    if (placeholder.isConnected) placeholder.replaceWith(element);
    else element.remove();
  }
  titleFlights.add(flight);
  void expand.finished.then(restore, restore);
}
function clearSpaceEnter(reason = "navigation"): void {
  if (!spaceEnterBorder) return;
  navigationDebug.log("cleanup", { target:"card-enter", reason });
  spaceEnterBorder.animation.cancel();
  for (const animation of spaceEnterBorder.contentAnimations) animation.cancel();
  spaceEnterBorder.element.remove();
  spaceEnterBorder = undefined;
  spaceShell.classList.remove("is-entering");
}
function clearSidebarEnter(reason = "navigation"): void {
  if (sidebarEnterAnimation) navigationDebug.log("cleanup", { target:"sidebar-enter", reason });
  sidebarEnterAnimation?.animation.cancel();
  sidebarEnterAnimation = undefined;
}
function clearRootFrameTransition(reason = "navigation"): void {
  if (!rootFrameTransition) return;
  navigationDebug.log("cleanup", { target:"root-frame", reason });
  const card = rootFrameTransition.card;
  if (card) {
    // Commit the real border immediately, without transitioning from transparent.
    card.classList.add("is-frame-settling");
    card.classList.remove("is-frame-moving");
    void card.offsetWidth;
  }
  rootFrameTransition.animation.cancel();
  rootFrameTransition.element.remove();
  card?.classList.remove("is-frame-settling");
  rootFrameTransition = undefined;
}
function animateRootFrame(card: HTMLElement, entering: boolean): void {
  if (reducedMotion.matches) { navigationDebug.log("animation-skip", {name:"root-frame",reason:"reduced-motion",entering}); return; }
  const frame = card.querySelector<HTMLElement>(":scope > .space-ancestor-frame");
  const title = card.querySelector<HTMLElement>(":scope > .page-title-ancestor");
  const header = document.querySelector<HTMLElement>(".site-header");
  if (!frame || !title || !header) { navigationDebug.log("animation-skip", {name:"root-frame",reason:"missing-element",frame:!!frame,title:!!title,header:!!header,entering}); return; }
  const frameRect = frame.getBoundingClientRect();
  const titleRect = title.getBoundingClientRect();
  const sidebarRect = sidebar.getBoundingClientRect();
  const mobile = getComputedStyle(sidebar).position === "sticky";
  const headerRect = header.getBoundingClientRect();
  const navLeft = entering ? (mobile ? 0 : sidebarRect.right) : (mobile ? -1 : sidebarRect.left);
  const navTop = entering ? (mobile ? Math.max(headerRect.bottom, sidebarRect.bottom) : headerRect.bottom) : headerRect.top;
  const targetTop = titleRect.top;
  if (!frameRect.width || frameRect.bottom <= targetTop || targetTop >= window.innerHeight) { navigationDebug.log("animation-skip", {name:"root-frame",reason:"empty-or-offscreen",frame:debugRect(frameRect),title:debugRect(titleRect),entering}); return; }
  const target = {
    left: `${frameRect.left}px`, top: `${targetTop}px`,
    width: `${frameRect.width}px`, height: `${Math.max(0, frameRect.bottom - targetTop)}px`,
    boxShadow: getComputedStyle(card).boxShadow,
    borderRightColor: "var(--space-frame-color)",
  };
  const start = {
    left: `${navLeft}px`, top: `${navTop}px`,
    width: `${Math.max(0, frameRect.right - navLeft)}px`,
    height: `${Math.max(0, frameRect.bottom - navTop)}px`,
    boxShadow: "none",
    borderRightColor: "transparent",
  };
  const overlay = document.createElement("div");
  overlay.className = "space-root-frame-transition";
  overlay.setAttribute("aria-hidden", "true");
  document.body.append(overlay);
  if (entering) card.classList.add("is-frame-moving");
  const animation = overlay.animate(entering ? [start, target] : [target, start], {
    duration: spaceMotion.duration, easing: spaceMotion.easing, fill: "both",
  });
  navigationDebug.watch("root-frame", animation, { entering, frame:debugRect(frameRect), title:debugRect(titleRect), start, target },()=>({connected:overlay.isConnected,layout:debugLayout(overlay)}));
  rootFrameTransition = { element: overlay, animation, card: entering ? card : undefined, scrollX: window.scrollX, scrollY: window.scrollY };
  void animation.finished.catch(() => {}).finally(() => {
    if (rootFrameTransition?.animation === animation) clearRootFrameTransition("finished");
  });
}
function animateSidebarChild(sibling = false): void {
  if (reducedMotion.matches) { navigationDebug.log("animation-skip", {name:"sidebar-child",reason:"reduced-motion",sibling}); return; }
  const bounds = spaceShell.getBoundingClientRect();
  if (!bounds.width || !bounds.height || bounds.top >= window.innerHeight) { navigationDebug.log("animation-skip", {name:"sidebar-child",reason:"empty-or-offscreen",bounds:debugRect(bounds),sibling}); return; }
  const distance = sibling ? 32 : window.innerHeight - bounds.top + 1;
  const animation = spaceShell.animate([
    { transform: `translateY(${distance}px)`, ...(sibling ? { opacity: 0 } : {}) },
    { transform: "translateY(0)", ...(sibling ? { opacity: 1 } : {}) },
  ], { duration: sibling ? spaceMotion.sibling : spaceMotion.sidebar, easing: spaceMotion.easing });
  navigationDebug.watch("sidebar-child", animation, { sibling, bounds:debugRect(bounds), distance },()=>({connected:spaceShell.isConnected,layout:debugLayout(spaceShell)}));
  sidebarEnterAnimation = { animation, scrollX: window.scrollX, scrollY: window.scrollY };
  void animation.finished.catch(() => {}).finally(() => {
    if (sidebarEnterAnimation?.animation === animation) sidebarEnterAnimation = undefined;
  });
}
function animateEnteredCardBorder(source: NonNullable<typeof pendingNavigationCardBorder>): void {
  if (reducedMotion.matches || source.rect.bottom <= 0 || source.rect.top >= window.innerHeight) { navigationDebug.log("animation-skip", {name:"card-enter",reason:reducedMotion.matches?"reduced-motion":"source-offscreen",source:debugRect(source.rect)}); return; }
  const shell = spaceShell.getBoundingClientRect();
  const heading = pageHeading.getBoundingClientRect();
  if (!source.rect.width || !source.rect.height || !shell.width || shell.bottom <= heading.top) { navigationDebug.log("animation-skip", {name:"card-enter",reason:"empty-geometry",source:debugRect(source.rect),shell:debugRect(shell),heading:debugRect(heading)}); return; }

  const shellStyle = getComputedStyle(spaceShell);
  const headingStyle = getComputedStyle(pageHeading);
  const borderWidth = `${headingStyle.borderTopWidth} ${shellStyle.borderRightWidth} 0px ${shellStyle.borderLeftWidth}`;
  const borderColor = `${headingStyle.borderTopColor} ${shellStyle.borderRightColor} transparent ${shellStyle.borderLeftColor}`;
  const border = document.createElement("div");
  border.className = "space-enter-border";
  border.setAttribute("aria-hidden", "true");
  document.body.append(border);
  spaceShell.classList.add("is-entering");
  const animation = border.animate([
    {
      left: `${source.rect.left}px`, top: `${source.rect.top}px`,
      width: `${source.rect.width}px`, height: `${source.rect.height}px`,
      borderWidth: source.borderWidth, borderColor: source.borderColor,
    },
    {
      left: `${shell.left}px`, top: `${heading.top}px`,
      width: `${shell.width}px`, height: `${shell.bottom - heading.top}px`,
      borderWidth, borderColor,
    },
  ], { duration: spaceMotion.duration, easing: spaceMotion.easing, fill: "both" });
  navigationDebug.watch("card-border", animation, { source:debugRect(source.rect), shell:debugRect(shell), heading:debugRect(heading), borderWidth, borderColor },()=>({connected:border.isConnected,layout:debugLayout(border)}));
  const contentAnimations: Animation[] = [];
  // Reveal the surface and its shadow from the source card, not just its content.
  const left = Math.max(0, Math.min(shell.width, source.rect.left - shell.left));
  const right = Math.max(left, Math.min(shell.width, source.rect.right - shell.left));
  const top = Math.max(0, Math.min(shell.height, source.rect.top - shell.top));
  const bottom = Math.max(top, Math.min(shell.height, source.rect.bottom - shell.top));
  contentAnimations.push(spaceShell.animate([
    { clipPath: `inset(${top}px ${shell.width - right}px ${shell.height - bottom}px ${left}px)`, boxShadow: "none" },
    { clipPath: "inset(-24px)", boxShadow: shellStyle.boxShadow },
  ], { duration: spaceMotion.duration, easing: spaceMotion.easing }));
  navigationDebug.watch("card-surface", contentAnimations[0]!, { left,right,top,bottom },()=>({connected:spaceShell.isConnected,layout:debugLayout(spaceShell)}));
  const contentBounds = pageStage.getBoundingClientRect();
  if (contentBounds.width && contentBounds.height) {
    const contentAnimation=pageStage.animate([
      { opacity: 0, transform: "translateY(8px)" },
      { opacity: 1, transform: "translateY(0)" },
    ], { delay: 60, duration: spaceMotion.duration - 60, easing: spaceMotion.easing, fill: "both" });
    contentAnimations.push(contentAnimation);
    navigationDebug.watch("card-content",contentAnimation,{bounds:debugRect(contentBounds)},()=>({connected:pageStage.isConnected,layout:debugLayout(pageStage)}));
  }
  if (!pageDescription.hidden) {
    const descriptionAnimation=pageDescription.animate([
      { opacity: 0, transform: "translateY(8px)" },
      { opacity: 0, offset: 0.2 },
      { opacity: 1, transform: "translateY(0)" },
    ], { duration: spaceMotion.duration, easing: spaceMotion.easing });
    contentAnimations.push(descriptionAnimation);
    navigationDebug.watch("card-description",descriptionAnimation,{},()=>({connected:pageDescription.isConnected,layout:debugLayout(pageDescription)}));
  }
  spaceEnterBorder = { element: border, animation, contentAnimations, scrollX: window.scrollX, scrollY: window.scrollY };
  void animation.finished.catch(() => {}).finally(() => {
    if (spaceEnterBorder?.animation === animation) clearSpaceEnter("finished");
  });
}
function clearSpaceExit(reason = "navigation"): void {
  if (!spaceExitLayer) return;
  navigationDebug.log("cleanup", { target:"card-exit", reason });
  for (const animation of spaceExitLayer.getAnimations({ subtree: true })) animation.cancel();
  spaceExitLayer.remove();
  spaceExitLayer = undefined;
}
function animateSpaceExit(exitingPaths: string[], sibling = false): void {
  clearSpaceExit();
  if (!exitingPaths.length || reducedMotion.matches) { navigationDebug.log("animation-skip", {name:"card-exit",reason:!exitingPaths.length?"no-exit-paths":"reduced-motion",exitingPaths,sibling}); return; }

  const layer = document.createElement("div");
  layer.className = "space-exit-layer";
  layer.inert = true;
  layer.setAttribute("aria-hidden", "true");
  const scrollPositions: { element: Element; top: number; left: number }[] = [];
  const exiting = new Set(exitingPaths);
  // The detached visual copy no longer inherits layout variables from .main.
  // Preserve them so its heading and content keep their original padding.
  const sourceStyle = getComputedStyle(spaceOuter);
  for (const property of ["--main-gutter", "--space-plane-pad-x", "--space-sticky-top", "--space-frame-step"]) {
    layer.style.setProperty(property, sourceStyle.getPropertyValue(property));
  }
  for (const frame of Array.from(spaceOuter.querySelectorAll<HTMLAnchorElement>(".space-ancestor-frame"))) {
    if (!exiting.has(frame.hash.slice(1))) continue;
    const title = frame.nextElementSibling;
    if (!title) continue;
    const bounds = frame.getBoundingClientRect();
    const { card, surface, clippedTop } = createExitCard(bounds, title.getBoundingClientRect().top);
    card.style.boxShadow = getComputedStyle(frame.parentElement!).boxShadow;
    surface.classList.add("space-exit-ancestor");
    const label = title.cloneNode(true) as HTMLElement;
    label.style.top = `${clippedTop}px`;
    surface.append(label);
    layer.append(card);
  }
  const activePage = navPages.find((page) => page.dataset.page === currentPath && !page.hidden);
  if (activePage && exiting.has(currentPath) && spaceShell.classList.contains("is-space")) {
    const bounds = spaceShell.getBoundingClientRect();
    const { card, surface, clippedTop } = createExitCard(bounds, pageHeading.getBoundingClientRect().top);
    card.style.boxShadow = getComputedStyle(spaceShell).boxShadow;
    card.classList.toggle("is-root-exit", spaceShell.parentElement === spaceOuter);
    const shell = spaceShell.cloneNode(false) as HTMLElement;
    shell.removeAttribute("style");
    const heading = pageHeading.cloneNode(true) as HTMLElement;
    heading.style.top = `${clippedTop}px`;
    // The real title may still be moving. Give the copy its settled text.
    heading.querySelector("h1")?.replaceChildren(currentTitle);
    const stage = pageStage.cloneNode(false) as HTMLElement;
    const pageCopy = activePage.cloneNode(true) as HTMLElement;
    const originalComposer = activePage.querySelector<HTMLElement>(".chat-form");
    const composerCopy = pageCopy.querySelector<HTMLElement>(".chat-form");
    if (originalComposer && composerCopy) {
      const composerBounds = originalComposer.getBoundingClientRect();
      Object.assign(composerCopy.style, {
        position: "absolute",
        top: `${composerBounds.top - bounds.top}px`,
        left: `${composerBounds.left - bounds.left}px`,
        width: `${composerBounds.width}px`,
        bottom: "auto",
      });
    }
    stage.append(pageCopy);
    shell.append(heading, stage);
    // Preserve the visible part of any nested scroll area in the visual copy.
    const originals = activePage.querySelectorAll("*");
    const copies = pageCopy.querySelectorAll("*");
    originals.forEach((element, index) => {
      const copy = copies[index];
      if (copy && (element.scrollTop || element.scrollLeft)) {
        scrollPositions.push({ element: copy, top: element.scrollTop, left: element.scrollLeft });
      }
    });
    for (const element of Array.from(shell.querySelectorAll("[id], [name], [autofocus], [form]"))) {
      for (const attribute of ["id", "name", "autofocus", "form"]) element.removeAttribute(attribute);
    }
    surface.append(shell);
    layer.append(card);
  }

  const cards = Array.from(layer.children).reverse();
  if (!cards.length) { navigationDebug.log("animation-skip", {name:"card-exit",reason:"no-matching-cards",exitingPaths,sibling}); return; }
  document.body.append(layer);
  for (const { element, top, left } of scrollPositions) element.scrollTo(left, top);
  spaceExitLayer = layer;
  const stagger = Math.min(spaceMotion.stagger, spaceMotion.maxStagger / Math.max(1, cards.length - 1));
  const viewportBottom = layer.getBoundingClientRect().bottom;
  const animations = cards.map((card, index) => {
    const bounds=card.getBoundingClientRect();
    const distance = sibling ? 32 : Math.max(0, viewportBottom - bounds.top + 1);
    // A quadratic curve gives the card a slow start and increasing speed.
    const duration = sibling ? spaceMotion.sibling : Math.min(380, Math.max(260, Math.sqrt(distance) * 12));
    const animation=card.animate([
      { transform: "translateY(0)", ...(sibling ? { opacity: 1 } : {}) },
      { transform: `translateY(${distance}px)`, ...(sibling ? { opacity: 0 } : {}) },
    ], { duration, delay: index * stagger, easing: sibling ? spaceMotion.easing : spaceMotion.fallEasing, fill: "both" });
    navigationDebug.watch("card-exit", animation, { index,sibling,distance,duration,delay:index*stagger,bounds:debugRect(bounds) },()=>({connected:card.isConnected,layout:debugLayout(card as HTMLElement)}));
    return animation;
  });
  void Promise.allSettled(animations.map((animation) => animation.finished)).then(() => {
    if (spaceExitLayer === layer) clearSpaceExit("finished");
  });
}
function createExitCard(bounds: DOMRect, titleTop: number): { card: HTMLElement; surface: HTMLElement; clippedTop: number } {
  const card = document.createElement("div");
  card.className = "space-exit-card";
  const clippedTop = Math.min(bounds.height, Math.max(0, titleTop - bounds.top));
  Object.assign(card.style, {
    top: `${bounds.top + clippedTop}px`,
    left: `${bounds.left}px`,
    width: `${bounds.width}px`,
    height: `${bounds.height - clippedTop}px`,
  });
  const surface = document.createElement("div");
  surface.className = "space-exit-surface";
  surface.style.height = `${bounds.height}px`;
  surface.style.top = `${-clippedTop}px`;
  card.append(surface);
  return { card, surface, clippedTop };
}
function cardFor(section: HTMLElement | undefined, path: string): HTMLElement | null {
  if (!section) return null;
  return Array.from(section.querySelectorAll<HTMLAnchorElement>(spaceCardSelector))
    .find((link) => link.hash.slice(1) === path) ?? null;
}
function pages(category: MenuCategory): MenuPage[] {
  return category.items.flatMap((item) => "children" in item ? item.children : [item]);
}
function closeMenu(): void {
  sidebar.classList.remove("is-open");
  menuToggle.setAttribute("aria-expanded", "false");
}
function markNavigationIntent(path: string, event: MouseEvent): void {
  if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) { navigationDebug.log("intent-skipped",{from:currentPath,to:path,reason:"modified-or-nonprimary-click"}); return; }
  pendingNavigationTitleSource = undefined;
  pendingNavigationCardBorder = undefined;
  pendingSidebarTarget = undefined;
  if (location.hash.slice(1) === path) {
    navigationDebug.log("intent-skipped",{from:currentPath,to:path,reason:"same-path"});
    event.preventDefault();
    pageTitle.focus({ preventScroll: true });
    return;
  }
  pendingNavigationOrigin = "click";
  clearTitleFlights();
  const link = event.target instanceof Element ? event.target.closest<HTMLAnchorElement>('a[href^="#/"]') : null;
  if (link?.closest("#secondary-nav")) pendingSidebarTarget = path;
  if (link?.matches(spaceCardSelector) && link.closest<HTMLElement>(".nav-page")?.dataset.page === currentPath) {
    const style = getComputedStyle(link);
    pendingNavigationCardBorder = { path, rect: link.getBoundingClientRect(), borderWidth: style.borderWidth, borderColor: style.borderColor };
  }
  const title = link?.querySelector<HTMLElement>("h2, h3, strong");
  if (link && title) {
    const style = getComputedStyle(title);
    pendingNavigationTitleSource = {
      path,
      element: title,
      source: title.getBoundingClientRect(),
      color: style.color,
      fontSize: parseFloat(style.fontSize),
    };
  }
  navigationDebug.log("intent", { from:currentPath,to:path,card:!!pendingNavigationCardBorder,sidebar:pendingSidebarTarget===path,source:pendingNavigationCardBorder?debugRect(pendingNavigationCardBorder.rect):undefined,title:!!pendingNavigationTitleSource,connected:link?.isConnected });
  if (navigationDebug.enabled() && link) {
    const section=link.closest<HTMLElement>(".nav-page"),icon=link.querySelector<HTMLElement>(".workspace-icon, .space-card-icon, .extension-icon-box");
    navigationDebug.log("intent-layout",{from:currentPath,to:path,link:debugLayout(link),section:section?debugLayout(section):undefined,icon:icon?debugLayout(icon):undefined});
  }
}
function createPageLink(page: MenuPage, path: string, className: string): HTMLAnchorElement {
  const link = document.createElement("a");
  link.href = `#${page.path}`;
  link.className = className;
  link.textContent = page.label;
  if (page.path === path) link.setAttribute("aria-current", "page");
  link.addEventListener("click", (event) => {
    closeMenu();
    markNavigationIntent(page.path, event);
  });
  return link;
}
function createPrimaryNavigation(): void {
  primaryNav.replaceChildren(primaryIndicator);
  for (const item of menu) {
    const link = document.createElement("a");
    link.href = `#${pages(item)[0]!.path}`;
    link.textContent = item.label;
    link.addEventListener("click", (event) => {
      closeMenu();
      markNavigationIntent(link.hash.slice(1), event);
    });
    primaryLinks.set(item, link);
    primaryNav.append(link);
  }
}
function setGroupExpanded(groupId: string, isExpanded: boolean, category: MenuCategory, path: string): void {
  if (isExpanded) expanded.add(groupId); else expanded.delete(groupId);
  const button = document.getElementById(`nav-toggle-${groupId}`) as HTMLButtonElement | null;
  const children = document.getElementById(`nav-children-${groupId}`) as HTMLDivElement | null;
  if (!button || !children) return;
  button.setAttribute("aria-expanded", String(isExpanded));
  const arrow = button.querySelector<HTMLElement>("[data-nav-arrow]");
  if (arrow) arrow.textContent = isExpanded ? "−" : "+";
  children.dataset.expanded = String(isExpanded);
  children.setAttribute("aria-hidden", String(!isExpanded));
  children.inert = !isExpanded;
  const currentChild = category.items.find((item): item is MenuGroup => "children" in item && item.id === groupId)?.children.some((child) => child.path === path);
  if (currentChild) moveSecondaryIndicator(isExpanded ? undefined : button);
}
function createSecondaryNavigation(category: MenuCategory, path: string): void {
  secondaryNav.replaceChildren(secondaryIndicator);
  for (const item of category.items) {
    if (!("children" in item)) {
      secondaryNav.append(createPageLink(item, path, "secondary-link"));
      continue;
    }
    const group = document.createElement("div");
    group.className = "nav-group";
    const button = document.createElement("button");
    button.type = "button";
    button.id = `nav-toggle-${item.id}`;
    button.className = "nav-group-toggle";
    button.setAttribute("aria-expanded", String(expanded.has(item.id)));
    button.setAttribute("aria-controls", `nav-children-${item.id}`);
    if (item.children.some((page) => page.path === path)) button.classList.add("has-current");
    const label = document.createElement("span"); label.textContent = item.label;
    const arrow = document.createElement("span"); arrow.dataset.navArrow = "true"; arrow.textContent = expanded.has(item.id) ? "−" : "+"; arrow.setAttribute("aria-hidden", "true");
    button.append(label, arrow);
    button.addEventListener("click", () => {
      setGroupExpanded(item.id, !expanded.has(item.id), category, currentPath);
      button.focus({ preventScroll: true });
      moveSecondaryIndicator();
    });
    group.append(button);
    const children = document.createElement("div");
    children.id = `nav-children-${item.id}`;
    children.className = "nav-children";
    children.dataset.expanded = String(expanded.has(item.id));
    children.setAttribute("aria-hidden", String(!expanded.has(item.id)));
    children.inert = !expanded.has(item.id);
    const inner = document.createElement("div");
    inner.className = "nav-children-inner";
    for (const page of item.children) inner.append(createPageLink(page, path, "secondary-link child-link"));
    children.append(inner);
    group.append(children);
    secondaryNav.append(group);
  }
  moveSecondaryIndicator();
}
function updateSecondarySelection(category: MenuCategory, path: string): void {
  secondaryNav.querySelectorAll<HTMLAnchorElement>("a.secondary-link").forEach((link) => {
    if (link.hash.slice(1) === path) link.setAttribute("aria-current", "page");
    else link.removeAttribute("aria-current");
  });
  for (const item of category.items) {
    if (!("children" in item)) continue;
    const currentChild = item.children.some((child) => child.path === path);
    document.getElementById(`nav-toggle-${item.id}`)?.classList.toggle("has-current", currentChild);
    if (currentChild && !expanded.has(item.id)) setGroupExpanded(item.id, true, category, path);
  }
  moveSecondaryIndicator();
}
function movePrimaryIndicator(): void {
  if (!activeCategory) return;
  const link = primaryLinks.get(activeCategory);
  if (!link) return;
  const navRect = primaryNav.getBoundingClientRect();
  const linkRect = link.getBoundingClientRect();
  const x = linkRect.left - navRect.left + primaryNav.scrollLeft;
  const width = linkRect.width;
  primaryIndicator.style.transform = `translateX(${x}px)`;
  primaryIndicator.style.width = `${width}px`;
}
function moveSecondaryIndicator(forcedTarget?: HTMLElement): void {
  const selected = forcedTarget ?? secondaryNav.querySelector<HTMLElement>('[aria-current="page"]');
  if (!selected) return;
  const closedGroup = selected.closest<HTMLElement>(".nav-children[data-expanded='false']");
  const target = closedGroup?.previousElementSibling as HTMLElement | null ?? selected;
  const navRect = secondaryNav.getBoundingClientRect();
  const rect = target.getBoundingClientRect();
  const y = rect.top - navRect.top + secondaryNav.scrollTop;
  const height = rect.height;
  secondaryIndicator.style.transform = `translateY(${y}px)`;
  secondaryIndicator.style.height = `${height}px`;
}
function saveRouteState(path: string): void {
  if (!path) return;
  const previous = routeStates.get(path);
  const active = document.activeElement;
  const section = navPages.find((page) => page.dataset.page === path);
  const focus = active instanceof HTMLElement && section?.contains(active) ? active : previous?.focus;
  routeStates.set(path, { scrollX: window.scrollX, scrollY: window.scrollY, sidebarScrollTop: sidebar.scrollTop, ...(focus ? { focus } : {}) });
}
function restoreRouteState(path: string, origin: "click" | "history" | "programmatic" | "initial"): void {
  if (origin === "initial") return;
  const state = routeStates.get(path);
  const section = navPages.find((page) => page.dataset.page === path);
  if (origin === "history" && state?.focus?.isConnected && section?.contains(state.focus)) state.focus.focus({ preventScroll: true });
  else if (path === "/model/chat") section?.focus({ preventScroll: true });
  else pageTitle.focus({ preventScroll: true });
  if (origin === "history" && state) {
    window.scrollTo({ left: state.scrollX, top: state.scrollY, behavior: "instant" });
    sidebar.scrollTop = state.sidebarScrollTop;
  } else {
    window.scrollTo({ left: 0, top: 0, behavior: "instant" });
  }
}
function renderNavigation(origin: "click" | "history" | "programmatic" | "initial" = "history"): void {
  let path = location.hash.slice(1) || "/overview/status";
  const extensionPath = path.startsWith("/extensions/installed/");
  if (waitsForExtensionRoutes(path, extensionsResolved)) { navigationDebug.log("navigation-deferred", {from:currentPath,to:path,origin}); return; }
  let dynamic = extensionRoutes.get(path);
  let category = categoryForNavigation(menu, path, !!dynamic);
  if (!category) {
    path = extensionPath ? "/extensions/installed" : "/overview/status";
    category = extensionPath ? extensionCategory : overviewCategory;
    dynamic = undefined;
    history.replaceState(null, "", `#${path}`);
  } else if (!location.hash) history.replaceState(null, "", `#${path}`);
  const page = dynamic?.page ?? pages(category).find((item) => item.path === path)!;
  const sidebarPath = dynamic ? "/extensions/installed" : path;
  if (currentPath === path && currentPath) {
    navigationDebug.log("navigation-skip",{from:currentPath,to:path,origin,reason:"same-path"});
    if (origin === "programmatic") pageTitle.focus({ preventScroll: true });
    return;
  }

  closeRouteModals();
  const previousPath = currentPath;
  const previousTitle = currentTitle;
  const categoryChanged = activeCategory !== category;
  const nextLevels = spaceLevels(path);
  const enteringChild = nextLevels.length > 0 && (previousPath === "/overview/status" || nextLevels.at(-2) === previousPath);
  const cardEntersChild = origin === "click" && enteringChild && pendingNavigationCardBorder?.path === path;
  const rootSwitch = usesRootPageTransition({ previousPath, categoryChanged, cardEntersChild });
  const direction = activeCategory && menu.indexOf(category) < menu.indexOf(activeCategory) ? -1 : 1;
  const rootSnapshot = rootSwitch ? captureRootPage() : undefined;
  clearRootPageMotion();
  const previousLevels = ["/overview/status", ...spaceLevels(previousPath)];
  const returnLevel = previousLevels.indexOf(path);
  const returning = !rootSwitch && previousPath !== path && returnLevel !== -1;
  navigationDebug.log("navigation-plan", { from:previousPath,to:path,origin,previousLevels,nextLevels,categoryChanged,rootSwitch,enteringChild,cardEntersChild,returning,sourceConnected:pendingNavigationTitleSource?.element.isConnected,source:pendingNavigationCardBorder?debugRect(pendingNavigationCardBorder.rect):undefined });
  clearTitleFlights();
  clearRootFrameTransition();
  const rootReturning = returning && nextLevels.length === 1 && previousLevels[1] === path;
  const oldRootCard = rootReturning ? spaceOuter.querySelector<HTMLElement>(":scope > .space-ancestor-card") : null;
  if (oldRootCard) animateRootFrame(oldRootCard, false);
  else if (rootReturning) navigationDebug.log("animation-skip",{name:"root-frame",reason:"root-card-not-found",entering:false});
  const sidebarSibling = origin === "click" && pendingSidebarTarget === path &&
    activeCategory === category && nextLevels.length > 0 &&
    previousLevels.length === nextLevels.length + 1 &&
    nextLevels.slice(0, -1).every((level, index) => level === previousLevels[index + 1]);
  clearSidebarEnter();
  let returningTitle: MovingTitle | undefined;
  if (returning && !reducedMotion.matches) {
    const source = ancestorTitles.find((title) => title.hash.slice(1) === path);
    if (source) {
      const range = document.createRange();
      range.selectNodeContents(source);
      const rect = range.getBoundingClientRect();
      if (rect.width && rect.height && rect.bottom > 0 && rect.top < window.innerHeight) {
        const element = document.createElement("span");
        element.className = "page-title-shared";
        element.textContent = source.textContent;
        element.setAttribute("aria-hidden", "true");
        element.setAttribute("role", "presentation");
        const style = getComputedStyle(source);
        returningTitle = { element, source: rect, color: style.color, fontSize: parseFloat(style.fontSize) };
      }
    }
  }
  clearSpaceEnter();
  animateSpaceExit(sidebarSibling ? [previousPath] : returning ? previousLevels.slice(returnLevel + 1) : [], sidebarSibling);

  if (currentPath) saveRouteState(currentPath);
  currentPath = path;
  activeCategory = category;
  currentTitle = page.label;
  lastVisited.set(category.label, path);
  for (const item of category.items) if ("children" in item && item.children.some((child) => child.path === path)) expanded.add(item.id);
  const clickedTitle = !rootSwitch && origin === "click" && pendingNavigationTitleSource?.path === path ? pendingNavigationTitleSource : undefined;
  pendingNavigationTitleSource = undefined;
  const sidebarChild = origin === "click" && pendingSidebarTarget === path && nextLevels.at(-2) === previousPath;
  pendingSidebarTarget = undefined;
  const clickedBorder = !rootSwitch && origin === "click" && enteringChild && pendingNavigationCardBorder?.path === path ? pendingNavigationCardBorder : undefined;
  pendingNavigationCardBorder = undefined;
  navigationDebug.log("dom-rebuild-start", {from:previousPath,to:path,clickedTitle:!!clickedTitle,clickedBorder:!!clickedBorder});
  const movingTitles = renderTitleHierarchy(path, previousPath, previousTitle, clickedTitle);
  if (returningTitle) {
    pageTitle.setAttribute("aria-label", currentTitle);
    pageTitle.replaceChildren(returningTitle.element);
  }
  const eyebrowText = dynamicEyebrows.get(path) ?? "";
  pageEyebrow.textContent = eyebrowText;
  pageEyebrow.hidden = !eyebrowText;
  pageDescription.textContent = dynamicDescriptions.get(path) ?? pageDescriptions[path] ?? "管理模块的连接参数、状态与服务能力。";
  sidebarHeading.textContent = category.label;
  const breadcrumbTrail = nextLevels.length > 1 ? nextLevels.map((level) => titleForPath(level) ?? page.label).join(" / ") : page.label;
  menuToggleLabel.textContent = `${category.label} / ${breadcrumbTrail}`;
  document.title = `${currentTitle} · ${webTitle}`;
  for (const section of navPages) {
    const hidden = section.dataset.page !== path;
    section.hidden = hidden;
    section.inert = hidden;
    section.removeAttribute("aria-hidden");
  }
  pageHeading.hidden = false;
  pageTitleBlock.append(pageTitle);
  headingCopy.append(pageEyebrow, pageTitleBlock, pageDescription);
  spaceShell.classList.toggle("is-space", nextLevels.length > 0);
  refreshButton.hidden = path !== "/overview/status";
  if (contextHeaderActions) contextHeaderActions.hidden = path !== "/model/context";
  if (memoryHeaderActions) memoryHeaderActions.hidden = path !== "/model/memory";
  if (lifecycleHeaderActions) lifecycleHeaderActions.hidden = path !== "/model/lifecycle";
  if (storageHeaderActions) storageHeaderActions.hidden = path !== "/model/storage";
  if (sandboxHeaderActions) sandboxHeaderActions.hidden = path !== "/model/sandbox";
  if (sandboxSchedulerHeaderActions) sandboxSchedulerHeaderActions.hidden = path !== "/model/sandbox/scheduler";
  primaryLinks.forEach((link, item) => {
    const targetPath = lastVisited.get(item.label) ?? pages(item)[0]!.path;
    link.href = `#${targetPath}`;
    if (item === category) link.setAttribute("aria-current", "true");
    else link.removeAttribute("aria-current");
  });
  if (categoryChanged) createSecondaryNavigation(category, sidebarPath);
  else updateSecondarySelection(category, sidebarPath);
  closeMenu();
  movePrimaryIndicator();
  moveSecondaryIndicator();
  restoreRouteState(path, returning ? "history" : origin);
  if (navigationDebug.enabled()) navigationDebug.log("dom-rebuild-complete", {from:previousPath,to:path,shell:debugLayout(spaceShell),heading:debugLayout(pageHeading),outer:debugLayout(spaceOuter),scrollX:window.scrollX,scrollY:window.scrollY});
  if (rootSnapshot) animateRootPage(rootSnapshot, direction);
  if (rootFrameTransition) {
    rootFrameTransition.scrollX = window.scrollX;
    rootFrameTransition.scrollY = window.scrollY;
  }
  animateTitle(movingTitles.previous);
  animateTitle(returningTitle ?? movingTitles.entered, Boolean(returningTitle));
  if (clickedBorder) animateEnteredCardBorder(clickedBorder);
  if (sidebarChild || sidebarSibling) animateSidebarChild(sidebarSibling);
  if (previousLevels.length === 2 && nextLevels.length > 1 && nextLevels[0] === previousPath) {
    const rootCard = spaceOuter.querySelector<HTMLElement>(":scope > .space-ancestor-card");
    if (rootCard) animateRootFrame(rootCard, true);
    else navigationDebug.log("animation-skip", {name:"root-frame",reason:"root-card-not-found",entering:true});
  }
  const section = navPages.find((item) => item.dataset.page === path);
  if (section && returning && origin === "click") {
    const target = cardFor(section, previousLevels[returnLevel + 1] ?? "");
    target?.focus({ preventScroll: true });
    navigationDebug.log("return-target", {found:!!target,from:previousPath,to:path});
  } else if (returning) navigationDebug.log("return-target",{found:false,reason:!section?"section-not-found":"not-click",from:previousPath,to:path});
  if (navigationDebug.enabled()) requestAnimationFrame(() => navigationDebug.log("next-frame", {from:previousPath,to:path,currentPath,shell:debugLayout(spaceShell),heading:debugLayout(pageHeading),scrollX:window.scrollX,scrollY:window.scrollY}));
}
function setWebTitle(title: string): void {
  webTitle = title;
  getElement<HTMLElement>("settings-web-title").textContent = title;
  document.title = `${currentTitle} · ${webTitle}`;
}
function goToOverview(): void {
  history.replaceState(null, "", "#/overview/status");
  renderNavigation("programmatic");
  syncLogPage();
}
menuToggle.addEventListener("click", () => {
  const open = sidebar.classList.toggle("is-open");
  menuToggle.setAttribute("aria-expanded", String(open));
});
document.addEventListener("click", (event) => {
  if (!(event.target instanceof Element)) return;
  const link = event.target.closest<HTMLAnchorElement>('a[href^="#/"]');
  if (!link || link.closest("#primary-nav, #secondary-nav") || event.defaultPrevented) return;
  markNavigationIntent(link.hash.slice(1), event);
  closeMenu();
});
document.querySelector<HTMLAnchorElement>(".skip-link")?.addEventListener("click", (event) => {
  event.preventDefault();
  getElement<HTMLElement>("main-content").focus();
});
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && sidebar.classList.contains("is-open")) {
    closeMenu();
    menuToggle.focus();
  }
});
window.addEventListener("hashchange", () => {
  const path = location.hash.slice(1) || "/overview/status";
  if (waitsForExtensionRoutes(path, extensionsResolved)) { navigationDebug.log("navigation-deferred", {from:currentPath,to:path,origin:pendingNavigationOrigin ?? "history",stage:"hashchange"}); return; }
  const origin = pendingNavigationOrigin ?? "history";
  pendingNavigationOrigin = null;
  renderNavigation(origin);
});
document.addEventListener("focusin", (event) => {
  const target = event.target;
  const section = navPages.find((item) => item.dataset.page === currentPath);
  if (target instanceof HTMLElement && section?.contains(target)) {
    const previous = routeStates.get(currentPath);
    routeStates.set(currentPath, { ...previous, scrollX: window.scrollX, scrollY: window.scrollY, sidebarScrollTop: sidebar.scrollTop, focus: target });
  }
});
window.addEventListener("scroll", () => {
  if (navigationDebug.enabled() && (titleFlights.size || rootFrameTransition || sidebarEnterAnimation || spaceEnterBorder)) navigationDebug.log("scroll", {scrollX:window.scrollX,scrollY:window.scrollY,rootFrameAt:rootFrameTransition?{x:rootFrameTransition.scrollX,y:rootFrameTransition.scrollY}:undefined,cardEnterAt:spaceEnterBorder?{x:spaceEnterBorder.scrollX,y:spaceEnterBorder.scrollY}:undefined});
  if (Array.from(titleFlights).some((flight) => flight.scrollX !== window.scrollX || flight.scrollY !== window.scrollY)) clearTitleFlights("scroll");
  if (rootFrameTransition && (rootFrameTransition.scrollX !== window.scrollX || rootFrameTransition.scrollY !== window.scrollY)) clearRootFrameTransition("scroll");
  if (sidebarEnterAnimation && (sidebarEnterAnimation.scrollX !== window.scrollX || sidebarEnterAnimation.scrollY !== window.scrollY)) clearSidebarEnter("scroll");
  if (spaceEnterBorder && (spaceEnterBorder.scrollX !== window.scrollX || spaceEnterBorder.scrollY !== window.scrollY)) clearSpaceEnter("scroll");
  saveRouteState(currentPath);
}, { passive: true });
const indicatorResize = new ResizeObserver(() => {
  if (!activeCategory) return;
  movePrimaryIndicator();
  moveSecondaryIndicator();
});
indicatorResize.observe(primaryNav);
indicatorResize.observe(secondaryNav);
window.addEventListener("resize", () => {
  navigationDebug.log("resize", {width:window.innerWidth,height:window.innerHeight});
  clearTitleFlights("resize");
  clearRootFrameTransition("resize");
  clearSidebarEnter("resize");
  clearSpaceEnter("resize");
  clearSpaceExit("resize");
  movePrimaryIndicator();
  moveSecondaryIndicator();
});
reducedMotion.addEventListener("change", () => {
  if (!reducedMotion.matches) return;
  clearTitleFlights();
  clearRootFrameTransition();
  clearSidebarEnter();
  clearSpaceEnter();
  clearSpaceExit();
});

createPrimaryNavigation();
renderNavigation("initial");

function formatUptime(milliseconds: number): string {
  const seconds = Math.max(0, Math.floor(milliseconds / 1000));
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  if (hours > 0) return `${hours} 小时 ${minutes} 分钟`;
  if (minutes > 0) return `${minutes} 分钟`;
  return `${seconds} 秒`;
}

function formatTime(value: string): string {
  return new Date(value).toLocaleTimeString("zh-CN", { hour12: false });
}

function isHealthResponse(value: unknown): value is HealthResponse {
  if (!value || typeof value !== "object") return false;
  const data = value as Record<string, unknown>;
  return data.status === "ok"
    && typeof data.service === "string"
    && typeof data.version === "string"
    && typeof data.uptimeMs === "number"
    && Number.isFinite(data.uptimeMs)
    && typeof data.startedAt === "string"
    && typeof data.checkedAt === "string";
}

async function refreshStatus(): Promise<void> {
  if (refreshButton.disabled) return;
  refreshButton.disabled = true;
  refreshLabel.textContent = "正在刷新";
  try {
    const response = await fetch("/api/health", {
      cache: "no-store",
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const payload: unknown = await response.json();
    if (!isHealthResponse(payload)) throw new Error("服务返回了不符合约定的数据");

    statusDot.className = "status-dot is-online";
    getElement<HTMLElement>("status-panel").dataset.state = "online";
    getElement<HTMLElement>("health-state").textContent = "ONLINE";
    statusLabel.textContent = "后端已连接";
    mainStatus.textContent = "服务运行正常";
    statusDescription.textContent = "已连接到 Stardust Server";
    serverVersion.textContent = `v${payload.version}`;
    serverUptime.textContent = formatUptime(payload.uptimeMs);
    lastChecked.textContent = formatTime(payload.checkedAt);
  } catch (error) {
    statusDot.className = "status-dot is-offline";
    getElement<HTMLElement>("status-panel").dataset.state = "offline";
    getElement<HTMLElement>("health-state").textContent = "OFFLINE";
    statusLabel.textContent = "后端未连接";
    mainStatus.textContent = "无法连接到服务";
    statusDescription.textContent = error instanceof Error ? error.message : "未知错误";
    serverVersion.textContent = "—";
    serverUptime.textContent = "—";
    lastChecked.textContent = "—";
  } finally {
    refreshButton.disabled = false;
    refreshLabel.textContent = "刷新状态";
  }
}

type ThemePreference = "system" | "light" | "dark";
const themeKey = "stardust-theme";

function applyTheme(preference: ThemePreference): void {
  if (preference === "system") {
    delete document.documentElement.dataset.theme;
  } else {
    document.documentElement.dataset.theme = preference;
  }
  themeSelect.value = preference;
  setupThemeSelect.value = preference;
}

let storedTheme: string | null = null;
try {
  storedTheme = localStorage.getItem(themeKey);
} catch {
  // The interface still follows the system when storage is unavailable.
}
applyTheme(storedTheme === "light" || storedTheme === "dark" ? storedTheme : "system");
function setThemePreference(preference: ThemePreference): void {
  applyTheme(preference);
  try {
    localStorage.setItem(themeKey, preference);
  } catch {
    // The selected theme remains active for this page session.
  }
}
themeSelect.addEventListener("change", () => setThemePreference(themeSelect.value as ThemePreference));
setupThemeSelect.addEventListener("change", () => setThemePreference(setupThemeSelect.value as ThemePreference));
refreshButton.addEventListener("click", () => void refreshStatus());
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) void refreshStatus();
});
void refreshStatus();
setInterval(() => {
  if (!document.hidden) void refreshStatus();
}, 30_000);



type SetupConfig = {
  service: { description: string };
  server: { host: string; port: number };
  web: { title: string };
};
const setupDialog = getElement<HTMLDialogElement>("setup-dialog");
const setupForm = getElement<HTMLFormElement>("setup-form");
const setupDescription = getElement<HTMLTextAreaElement>("setup-description");
const setupTitle = getElement<HTMLInputElement>("setup-title");
const setupBack = getElement<HTMLButtonElement>("setup-back");
const setupNext = getElement<HTMLButtonElement>("setup-next");
const setupSubmit = getElement<HTMLButtonElement>("setup-submit");
const setupError = getElement<HTMLElement>("setup-error");
const setupStateError = getElement<HTMLElement>("setup-state-error");
const setupSteps = Array.from(document.querySelectorAll<HTMLElement>(".setup-step"));
let setupStep = 0;
let setupFinished = false;
let setupLoaded = false;
let setupBusy = false;

function setSetupError(message: string): void {
  setupError.textContent = message;
  setupError.hidden = !message;
}
function showSetupStep(step: number): void {
  setupStep = step;
  setSetupError("");
  setupSteps.forEach((section, index) => { section.hidden = index !== step; });
  document.querySelectorAll(".setup-progress span").forEach((item, index) => {
    if (index === step) item.setAttribute("aria-current", "step");
    else item.removeAttribute("aria-current");
  });
  setupBack.hidden = step === 0;
  setupNext.hidden = step === 2;
  setupSubmit.hidden = step !== 2;
  const heading = setupSteps[step]?.querySelector("h2");
  if (heading) {
    heading.id ||= `setup-step-heading-${step}`;
    setupDialog.setAttribute("aria-labelledby", heading.id);
    heading.tabIndex = -1;
    if (setupDialog.open) heading.focus();
  }
  if (step === 2) {
    getElement<HTMLElement>("summary-description").textContent = setupDescription.value || "—";
    getElement<HTMLElement>("summary-title").textContent = setupTitle.value;
  }
}
function validateSetupStep(): boolean {
  const fields = setupStep === 1 ? [setupTitle] : [];
  for (const field of fields) {
    field.setCustomValidity(field.type !== "number" && !field.value.trim() ? "此项不能为空。" : "");
    if (!field.reportValidity()) return false;
  }
  return true;
}
async function refreshSetupState(): Promise<void> {
  if (setupFinished) return;
  try {
    const response = await fetch("/api/v1/setup/state", { cache: "no-store", signal: AbortSignal.timeout(5000) });
    if (!response.ok) throw new Error("状态不可用");
    const state = await response.json() as { initialized: boolean; config?: SetupConfig; webTitle?: string };
    if (setupFinished) return;
    if (typeof state.initialized !== "boolean") throw new Error("状态不可用");
    setupStateError.hidden = true;
    if (state.initialized) {
      setupFinished = true;
      if (typeof state.webTitle === "string") setWebTitle(state.webTitle);
      if (setupDialog.open) closeModal(setupDialog);
      if (setupLoaded) goToOverview();
      showModel();
    } else if (!setupLoaded && state.config) {
      setupDescription.value = state.config.service.description;
      setupTitle.value = state.config.web.title;
      setupLoaded = true;
      showSetupStep(0);
      openModal(setupDialog, { keepOnRouteChange: true });
    } else if (!setupLoaded) throw new Error("状态不可用");
  } catch {
    if (!setupLoaded) setupStateError.hidden = false;
  }
}
setupDialog.addEventListener("cancel", (event) => event.preventDefault());
setupNext.addEventListener("click", () => { if (validateSetupStep()) showSetupStep(setupStep + 1); });
setupBack.addEventListener("click", () => showSetupStep(setupStep - 1));
getElement<HTMLButtonElement>("setup-retry").addEventListener("click", () => void refreshSetupState());
setupForm.addEventListener("submit", (event) => {
  event.preventDefault();
  if (setupBusy || setupStep !== 2) return;
  setupBusy = true;
  setupSubmit.disabled = true;
  setupBack.disabled = true;
  setSetupError("");
  void (async () => {
    try {
      const response = await fetch("/api/v1/setup/complete", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ service: { description: setupDescription.value }, web: { title: setupTitle.value } }),
        signal: AbortSignal.timeout(10000),
      });
      if (response.status === 409) {
        await refreshSetupState();
        if (!setupFinished) throw new Error("初始化状态无法确认，请重试。");
        return;
      }
      if (!response.ok) {
        const data = await response.json() as { message?: string; error?: string };
        throw new Error(data.message || (data.error === "INVALID_ORIGIN" ? "请求来源校验失败，请检查反向代理配置。" : `保存失败（${data.error || response.status}）。`));
      }
      setupFinished = true;
      setWebTitle(setupTitle.value);
      closeModal(setupDialog);
      goToOverview();
      showModel();
    } catch (error) {
      setSetupError(error instanceof Error ? error.message : "保存失败，请重试。");
    } finally {
      setupBusy = false;
      setupSubmit.disabled = false;
      setupBack.disabled = false;
    }
  })();
});
document.addEventListener("visibilitychange", () => { if (!document.hidden) void refreshSetupState(); });
void refreshSetupState();
setInterval(() => { if (!document.hidden) void refreshSetupState(); }, 3000);

const serverSettingsForm = getElement<HTMLFormElement>("server-settings-form");
const serverPortInput = getElement<HTMLInputElement>("server-settings-port");
const serverSettingsFeedback = getElement<HTMLElement>("server-settings-feedback");
async function loadServerSettings(body?: { port: number }): Promise<void> {
  const response = await fetch("/api/v1/server/settings", body ? { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) } : { cache: "no-store" });
  const data = await response.json() as { savedPort?: number; runningPort?: number; portOverridden?: boolean; message?: string; error?: string };
  if (!response.ok) throw new Error(data.message || data.error || `请求失败（${response.status}）`);
  serverPortInput.value = String(data.savedPort);
  getElement<HTMLElement>("server-running-port").textContent = String(data.runningPort ?? "未知");
  if (data.portOverridden) serverSettingsFeedback.textContent = "STARDUST_PORT 环境配置覆盖了保存的端口；移除覆盖后保存的端口才能生效。";
}
serverSettingsForm.addEventListener("submit", event => {
  event.preventDefault();
  if (!serverPortInput.reportValidity()) return;
  serverSettingsFeedback.textContent = "";
  void loadServerSettings({ port: Number(serverPortInput.value) }).then(() => { serverSettingsFeedback.textContent ||= "已保存，端口修改将在下次服务重启后生效。"; }).catch(error => { serverSettingsFeedback.textContent = error instanceof Error ? error.message : "保存失败"; });
});
window.addEventListener("hashchange", () => { if (location.hash === "#/settings/server") void loadServerSettings().catch(error => { serverSettingsFeedback.textContent = error.message; }); });
void loadServerSettings().catch(() => {});

initManagement();

type ModelView = { baseUrl: string; modelId: string; timeoutMs: number; stream: boolean; keyConfigured: boolean; keySource: "process" | "file" | "none"; fileKeyConfigured: boolean; processOverride: boolean };
type EmbeddingView = {
  enabled: boolean; providerId: "shared" | "custom"; baseUrl: string; sharedBaseUrl: string; modelId: string;
  timeoutMs: number; batchSize: number; dimensions: number | null;
  state: "not_configured" | "enabled" | "authorization_required" | "disabled";
  customKeyConfigured: boolean; customFileKeyConfigured: boolean; customProcessOverride: boolean;
};
const modelForm = getElement<HTMLFormElement>("model-form");
const modelUrl = getElement<HTMLInputElement>("model-url");
const modelId = getElement<HTMLInputElement>("model-id");
const modelList = getElement<HTMLSelectElement>("model-list");
const modelListLabel = getElement<HTMLElement>("model-list-label");
const modelScan = getElement<HTMLButtonElement>("model-scan");
const modelScanStatus = getElement<HTMLElement>("model-scan-status");
const modelTimeout = getElement<HTMLInputElement>("model-timeout");
const modelStream = getElement<HTMLInputElement>("model-stream");
const modelKey = getElement<HTMLInputElement>("model-key");
const modelClearKey = getElement<HTMLInputElement>("model-clear-key");
const modelKeyStatus = getElement<HTMLElement>("model-key-status");
const modelStatus = getElement<HTMLElement>("model-status");
const modelTestStatus = getElement<HTMLElement>("model-test-status");
const modelSave = getElement<HTMLButtonElement>("model-save");
const modelTest = getElement<HTMLButtonElement>("model-test");
const embeddingForm = getElement<HTMLFormElement>("embedding-form");
const embeddingProvider = getElement<HTMLSelectElement>("embedding-provider");
const embeddingSharedUrl = getElement<HTMLElement>("embedding-shared-url");
const embeddingCustomFields = getElement<HTMLElement>("embedding-custom-fields");
const embeddingUrl = getElement<HTMLInputElement>("embedding-url");
const embeddingModelId = getElement<HTMLInputElement>("embedding-model-id");
const embeddingTimeout = getElement<HTMLInputElement>("embedding-timeout");
const embeddingBatchSize = getElement<HTMLInputElement>("embedding-batch-size");
const embeddingDimensions = getElement<HTMLInputElement>("embedding-dimensions");
const embeddingEnabled = getElement<HTMLInputElement>("embedding-enabled");
const embeddingKey = getElement<HTMLInputElement>("embedding-key");
const embeddingClearKey = getElement<HTMLInputElement>("embedding-clear-key");
const embeddingKeyStatus = getElement<HTMLElement>("embedding-key-status");
const embeddingState = getElement<HTMLElement>("embedding-state");
const embeddingConfigStatus = getElement<HTMLElement>("embedding-config-status");
const embeddingTestStatus = getElement<HTMLElement>("embedding-test-status");
const embeddingSave = getElement<HTMLButtonElement>("embedding-save");
const embeddingTest = getElement<HTMLButtonElement>("embedding-test");
let embeddingView: EmbeddingView | undefined;
let modelLoaded = false;
let savedModelBaseUrl = "";
const modelListStorageKey = "stardust.model.lists.v1";
function displayModelList(models: string[], categories?: Record<string, "chat" | "other">): void {
  const groups = ([['chat', '对话模型'], ['other', '其他模型']] as const).map(([category, label]) => {
    const group = document.createElement("optgroup"); group.label = label;
    for (const id of models.filter((item) => (isCompactModel(item) ? "other" : categories?.[item] ?? classifyModelName(item)) === category)) group.append(new Option(id, id));
    return group;
  });
  modelList.replaceChildren(new Option("选择模型", ""), ...groups.filter((group) => group.childElementCount));
  modelList.value = models.includes(modelId.value) ? modelId.value : "";
  modelListLabel.hidden = models.length === 0;
}
function restoreModelList(baseUrl: string): void {
  modelList.replaceChildren(); modelListLabel.hidden = true;
  try {
    const data: unknown = JSON.parse(localStorage.getItem(modelListStorageKey) ?? "{}");
    if (!data || typeof data !== "object" || Array.isArray(data)) return;
    const saved = (data as Record<string, { models?: unknown; categories?: Record<string, "chat" | "other"> }>)[baseUrl];
    if (!saved || !Array.isArray(saved.models) || !saved.models.every((id: unknown) => typeof id === "string")) return;
    displayModelList(saved.models as string[], saved.categories);
    if (saved.models.length) modelScanStatus.textContent = `已恢复 ${saved.models.length} 个扫描结果；可重新扫描更新。`;
  } catch { /* Scanning remains available if browser storage is unavailable. */ }
}

async function modelRequest(path: string, body?: unknown): Promise<unknown> {
  let response: Response;
  try {
    response = await fetch(path, body === undefined ? { cache: "no-store" } : {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(130000),
    });
  } catch {
    throw new Error(noModelResponseMessage());
  }
  let data: unknown;
  try { data = await response.json(); }
  catch {
    if (!response.ok) throw new Error(formatModelError(undefined, response.status));
    throw new Error("Stardust 服务端返回了无法识别的响应。");
  }
  if (!response.ok) {
    throw new Error(formatModelError((data as { error?: unknown })?.error, response.status));
  }
  return data;
}
function renderModelConfig(config: ModelView): void {
  savedModelBaseUrl = config.baseUrl;
  getElement<HTMLElement>("overview-model").textContent = config.modelId || "尚未配置模型";
  modelUrl.value = config.baseUrl;
  modelId.value = config.modelId;
  modelTimeout.value = String(config.timeoutMs);
  modelStream.checked = config.stream;
  modelKey.value = "";
  modelClearKey.checked = false;
  restoreModelList(config.baseUrl);
  modelKey.disabled = false;
  if (config.processOverride) {
    modelKeyStatus.textContent = `当前使用进程环境变量，文件中的密钥修改不会生效，直至移除进程变量并重启。文件密钥${config.fileKeyConfigured ? "已配置" : "未配置"}。`;
  } else {
    modelKeyStatus.textContent = config.keyConfigured ? "API Key 已配置；留空可保留。" : "API Key 未配置；本地无鉴权服务可留空。";
  }
}

function canonicalModelBaseUrl(value: string): string {
  try { return new URL(value).toString().replace(/\/+$/, ""); }
  catch { return ""; }
}

function renderEmbeddingProvider(): void {
  const custom = embeddingProvider.value === "custom";
  embeddingCustomFields.hidden = !custom;
  embeddingUrl.disabled = !custom;
  embeddingKey.disabled = !custom || embeddingClearKey.checked;
  embeddingClearKey.disabled = !custom;
  embeddingSharedUrl.hidden = custom;
  embeddingSharedUrl.textContent = embeddingView?.sharedBaseUrl || "请先保存对话模型服务的 API Base URL。";
}

function renderEmbeddingState(state: EmbeddingView["state"]): void {
  embeddingState.textContent = {
    not_configured: "尚未配置向量模型",
    disabled: "已配置，尚未授权发送真实记忆或查询",
    authorization_required: "Provider 地址已变更，请核对地址后重新授权",
    enabled: "已授权。可在连接测试中验证模型能力。",
  }[state];
}

function renderEmbeddingConfig(config: EmbeddingView): void {
  embeddingView = config;
  embeddingProvider.value = config.providerId;
  embeddingUrl.value = config.baseUrl;
  embeddingModelId.value = config.modelId;
  embeddingTimeout.value = String(config.timeoutMs);
  embeddingBatchSize.value = String(config.batchSize);
  embeddingDimensions.value = config.dimensions === null ? "" : String(config.dimensions);
  embeddingEnabled.checked = config.state === "enabled";
  embeddingKey.value = "";
  embeddingClearKey.checked = false;
  embeddingKeyStatus.textContent = config.customProcessOverride
    ? `进程环境变量优先。文件密钥${config.customFileKeyConfigured ? "已配置" : "未配置"}。`
    : config.customKeyConfigured ? "已有密钥；留空可保留。" : "本地无鉴权服务可留空。";
  renderEmbeddingProvider();
  renderEmbeddingState(config.state);
}

function showModel(): void {
  showExtensions();
  window.dispatchEvent(new Event("stardust-conversations-ready"));
  if (modelLoaded) return;
  modelLoaded = true;
  void modelRequest("/api/v1/model/config").then((value) => renderModelConfig(value as ModelView)).catch((error: unknown) => {
    modelLoaded = false;
    getElement<HTMLElement>("overview-model").textContent = "配置读取失败";
    modelStatus.textContent = error instanceof Error ? error.message : "无法读取模型配置。";
  });
  if (!embeddingView) void modelRequest("/api/v1/model/embedding/config").then((value) => {
    renderEmbeddingConfig(value as EmbeddingView);
    embeddingSave.disabled = false;
  }).catch((error: unknown) => {
    embeddingConfigStatus.textContent = error instanceof Error ? error.message : "无法读取 Embedding 配置。";
  });
}
function setModelBusy(busy: boolean): void { modelSave.disabled = busy; modelTest.disabled = busy; modelScan.disabled = busy; }
modelScan.addEventListener("click", () => {
  if (modelScan.disabled) return;
  setModelBusy(true);
  modelScanStatus.textContent = "正在扫描已保存的服务…";
  void modelRequest("/api/v1/model/list", {}).then((value) => {
    const { models, categories } = value as { models: string[]; categories?: Record<string, "chat" | "other"> };
    displayModelList(models, categories);
    modelScanStatus.textContent = models.length ? categories ? `找到 ${models.length} 个模型，选择后请保存。` : `找到 ${models.length} 个模型；当前根据名称分类，重启后端可使用服务商能力信息。` : "未找到模型，可手动输入模型 ID。";
    try {
      const data = JSON.parse(localStorage.getItem(modelListStorageKey) ?? "{}") as Record<string, unknown>;
      Object.defineProperty(data, savedModelBaseUrl, { value: { models, categories }, enumerable: true, configurable: true, writable: true });
      localStorage.setItem(modelListStorageKey, JSON.stringify(data));
    } catch { modelScanStatus.textContent += " 扫描结果无法保存。"; }
  }).catch((error: unknown) => { modelScanStatus.textContent = error instanceof Error ? error.message : "扫描失败，请检查已保存的服务配置。"; })
    .finally(() => setModelBusy(false));
});
modelList.addEventListener("change", () => { if (modelList.value) modelId.value = modelList.value; });
modelId.addEventListener("input", () => { modelList.value = modelId.value; });
modelClearKey.addEventListener("change", () => { modelKey.disabled = modelClearKey.checked; });
modelForm.addEventListener("submit", (event) => {
  event.preventDefault();
  if (modelSave.disabled) return;
  setModelBusy(true);
  modelStatus.textContent = "正在保存…";
  const keyAction = modelClearKey.checked ? "clear" : modelKey.value ? "set" : "keep";
  const input: Record<string, unknown> = { baseUrl: modelUrl.value, modelId: modelId.value, timeoutMs: modelTimeout.valueAsNumber, stream: modelStream.checked, keyAction };
  if (keyAction === "set") input.apiKey = modelKey.value;
  void modelRequest("/api/v1/model/config", input).then((value) => {
    const config = value as ModelView;
    renderModelConfig(config);
    if (embeddingView) {
      const sharedBaseUrl = canonicalModelBaseUrl(config.baseUrl);
      if (sharedBaseUrl !== embeddingView.sharedBaseUrl && embeddingProvider.value === "shared") {
        embeddingEnabled.checked = false;
        if (embeddingView.providerId === "shared" && embeddingView.enabled) renderEmbeddingState("authorization_required");
      }
      embeddingView.sharedBaseUrl = sharedBaseUrl;
      renderEmbeddingProvider();
    }
    modelStatus.textContent = "配置已保存。";
  }).catch((error: unknown) => { modelStatus.textContent = error instanceof Error ? error.message : "保存失败，请重试。"; })
    .finally(() => setModelBusy(false));
});
modelTest.addEventListener("click", () => {
  if (modelTest.disabled) return;
  setModelBusy(true);
  modelTestStatus.textContent = "正在测试已保存的配置…";
  void modelRequest("/api/v1/model/test", {}).then(() => { modelTestStatus.textContent = "连接测试成功。"; })
    .catch((error: unknown) => { modelTestStatus.textContent = error instanceof Error ? error.message : "连接测试失败。"; })
    .finally(() => setModelBusy(false));
});
embeddingProvider.addEventListener("change", () => {
  embeddingEnabled.checked = false;
  renderEmbeddingProvider();
});
embeddingUrl.addEventListener("input", () => {
  if (canonicalModelBaseUrl(embeddingUrl.value) !== canonicalModelBaseUrl(embeddingView?.baseUrl ?? "")) embeddingEnabled.checked = false;
});
embeddingClearKey.addEventListener("change", renderEmbeddingProvider);
embeddingForm.addEventListener("submit", (event) => {
  event.preventDefault();
  if (!embeddingView || embeddingSave.disabled) return;
  embeddingSave.disabled = true;
  embeddingConfigStatus.textContent = "正在保存…";
  const keyAction = embeddingProvider.value !== "custom" ? "keep" : embeddingClearKey.checked ? "clear" : embeddingKey.value ? "set" : "keep";
  const input = {
    providerId: embeddingProvider.value, baseUrl: embeddingUrl.value, sharedBaseUrl: embeddingView.sharedBaseUrl,
    modelId: embeddingModelId.value, timeoutMs: embeddingTimeout.valueAsNumber, batchSize: embeddingBatchSize.valueAsNumber,
    dimensions: embeddingDimensions.value ? embeddingDimensions.valueAsNumber : null, enabled: embeddingEnabled.checked, keyAction,
    ...(keyAction === "set" && { apiKey: embeddingKey.value }),
  };
  void modelRequest("/api/v1/model/embedding/config", input).then((value) => {
    renderEmbeddingConfig(value as EmbeddingView);
    embeddingConfigStatus.textContent = "Embedding 配置已保存。";
    embeddingTestStatus.textContent = "配置已保存，等待测试。";
  }).catch((error: unknown) => { embeddingConfigStatus.textContent = error instanceof Error ? error.message : "保存失败，请重试。"; })
    .finally(() => { embeddingSave.disabled = false; });
});
embeddingTest.addEventListener("click", () => {
  if (embeddingTest.disabled) return;
  embeddingTest.disabled = true;
  embeddingTestStatus.textContent = "正在测试已保存的 Embedding 配置…";
  void modelRequest("/api/v1/model/embedding/test", {}).then((value) => {
    const result = value as { capability: "available"; dimensions: number; durationMs: number };
    embeddingTestStatus.textContent = `连接测试成功，模型支持 Embedding。\n返回维度：${result.dimensions}\n耗时：${result.durationMs} 毫秒`;
  }).catch((error: unknown) => { embeddingTestStatus.textContent = error instanceof Error ? error.message : "Embedding 连接测试失败。"; })
    .finally(() => { embeddingTest.disabled = false; });
});
initializeConversationUI();
initializePeopleUI();
initializeContextLibraryUI();
initializeMemoryUI();
initializeLifecycleUI();
initializeStorageUI();
initializeSandboxUI();
initializeSandboxSchedulerUI();
initializeFlowBoard();

type ExtensionFieldView = { key: string; label: string; sensitive: boolean; required: boolean; configured: boolean; value?: string };
type ExtensionToolView = { id?: string; name: string; title?: string; description: string; approvalPolicy?: "required" | "automatic"; parameters: Record<string, unknown>; trusted?: boolean; enabled: boolean; available: boolean; unavailableReason?: string };
type ExtensionSkillView = { id: string; name: string; description: string; channels?: string[]; requiredCapabilities?: string[]; requiredAnyCapabilities?: string[]; enabled: boolean; available: boolean; trusted: boolean; status?: string; unavailableReason?: string };
type ExtensionPromptView = { id: string; name: string; description: string; version: string; scopes: string[]; order: number; maxBytes: number; enabled: boolean; available: boolean; trusted: boolean; status?: string; unavailableReason?: string };
type ExtensionLifecycleView = { id: string; qualifiedId: string; name: string; description: string; available: boolean; unavailableReason?: string };
type ExtensionChannelView = { id: string; channelId: string; name: string; description: string; enabled: boolean; available: boolean; state: string; unavailableReason?: string };
type ExtensionCapabilityDescriptor = { id: string; kind: "channel" | "tool" | "skill" | "prompt" | "lifecycle"; name: string; enabled: boolean; available: boolean; unavailableReason?: string };
type ExtensionPageView = { pageId: string; title: string; description: string; pageKind: string };
type ExtensionView = {
  id: string;
  name: string;
  version: string;
  contractVersion?: number;
  description: string;
  bundled?: boolean;
  builtin?: boolean;
  installed: boolean;
  enabled: boolean;
  loaded?: boolean;
  configured?: boolean;
  state: string;
  error?: string;
  migration?: { status: "pending_migration"; reason: string };
  capabilityKinds?: ("channel" | "tool" | "skill" | "prompt" | "lifecycle")[];
  capabilities?: ExtensionCapabilityDescriptor[];
  channel?: ExtensionChannelView;
  fields: ExtensionFieldView[];
  managementPages: ExtensionPageView[];
  skills: ExtensionSkillView[];
  prompts?: ExtensionPromptView[];
  lifecycles?: ExtensionLifecycleView[];
  skillWarnings?: string[];
  promptWarnings?: string[];
  storageDeclared?: boolean;
  tools: ExtensionToolView[];
};
const extensionList = getElement<HTMLElement>("extension-list");
const extensionAvailableGroup = getElement<HTMLElement>("extension-available-group");
const extensionAvailableList = getElement<HTMLElement>("extension-available-list");
const extensionDiagnosticList = getElement<HTMLElement>("extension-diagnostic-list");
const extensionFeedback = getElement<HTMLElement>("extension-feedback");
const starcoreCountInstalled = getElement<HTMLElement>("starcore-count-installed");
const starcoreCountEnabled = getElement<HTMLElement>("starcore-count-enabled");
const starcoreCountConnected = getElement<HTMLElement>("starcore-count-connected");
const starcoreCountAvailable = getElement<HTMLElement>("starcore-count-available");
type StatusTone = "connected" | "pending" | "unconfigured" | "disabled" | "error";
type StatusSpec = { tone: StatusTone; label: string; detail?: string };
type StatusBadgeHandle = { element: HTMLElement; update: (spec: StatusSpec) => void };
type ExtensionFieldUI = { input: HTMLInputElement; clear?: HTMLInputElement; note?: HTMLElement; meta: HTMLElement };
type ExtensionUI = {
  sections: HTMLElement[];
  statuses: StatusBadgeHandle[];
  errors: HTMLElement[];
  fields: Map<string, ExtensionFieldUI>;
  enables: HTMLButtonElement[];
  disables: HTMLButtonElement[];
  tools: Map<string, { status: StatusBadgeHandle; toggle: HTMLButtonElement }>;
  skills: Map<string, { status: StatusBadgeHandle; toggle: HTMLButtonElement }>;
  prompts: Map<string, { status: StatusBadgeHandle; toggle: HTMLButtonElement }>;
  syncCallbacks: ((item: ExtensionView) => void)[];
};
const extensionPages = new Map<string, ExtensionUI>();
const extensionListCards = new Map<string, { card: HTMLAnchorElement; status: StatusBadgeHandle; capStrip: HTMLElement; kindNode: HTMLElement }>();
let extensionsLoaded = false;
let extensionsBusy = false;
let extensionSignature = "";
async function extensionRequest(path: string, body?: unknown): Promise<unknown> {
  let response: Response;
  try { response = await fetch(path, body === undefined ? { cache: "no-store" } : body instanceof FormData ? { method: "POST", body, signal: AbortSignal.timeout(280000) } : { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(130000) }); }
  catch { throw new Error("无法连接 Stardust 服务端。"); }
  const data = await response.json() as { error?: string };
  if (!response.ok) {
    const messages: Record<string, string> = {
      NOT_CONFIGURED: "请先保存必填配置。",
      INVALID_INPUT: "输入无效，请检查。",
      SAVE_FAILED: "保存失败，请重试。",
      DELETE_CONFIG_FAILED: "删除配置失败，请重试。",
      NOT_INSTALLED: "星核尚未安装。",
      ALREADY_INSTALLED: "星核已安装。",
      EXTENSION_NOT_CONNECTED: "星核当前未就绪或渠道未连接。",
      STARCORE_PENDING_MIGRATION: "此星核处于待迁移状态，禁止启动旧运行实例。",
      FLOW_CONTRACT_INVALID: "星核流程契约无效，已阻止启用。",
      FLOW_CONTRACT_INCOMPATIBLE: "星核流程契约不兼容，已阻止启用。",
      INVALID_TARGET: "目标不可用，请刷新测试目标。",
      TEST_IN_PROGRESS: "另一项测试正在进行。",
      TEST_LIMIT_REACHED: "本次运行的测试记录已达上限。",
    };
    throw new Error(messages[data.error ?? ""] ?? `操作失败（HTTP ${response.status}）。`);
  }
  return data;
}
function extensionButton(label: string): HTMLButtonElement {
  const button = document.createElement("button"); button.type = "button"; button.className = "setup-secondary"; button.textContent = label; return button;
}
async function validateLocalPngSelection(input: HTMLInputElement, report = true): Promise<File[] | undefined> {
  input.setCustomValidity("");
  const files = Array.from(input.files ?? []);
  const signature = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
  if (files.length !== 2) input.setCustomValidity("请恰好选择两张 PNG 图片。");
  else if (files.some((file) => file.type.toLowerCase() !== "image/png" || !file.name.toLowerCase().endsWith(".png") || file.size < 8 || file.size > 10 * 1024 * 1024)) input.setCustomValidity("两张图片都必须是 PNG，且单张不超过 10 MB。");
  if (input.validationMessage) { if (report) input.reportValidity(); return undefined; }
  const [first, second] = files;
  const [firstHeader, secondHeader, firstDigest, secondDigest] = await Promise.all([
    first!.slice(0, 8).arrayBuffer(), second!.slice(0, 8).arrayBuffer(),
    crypto.subtle.digest("SHA-256", await first!.arrayBuffer()), crypto.subtle.digest("SHA-256", await second!.arrayBuffer()),
  ]);
  if (!new Uint8Array(firstHeader).every((byte, index) => byte === signature[index]) || !new Uint8Array(secondHeader).every((byte, index) => byte === signature[index])) input.setCustomValidity("文件内容不是有效 PNG 文件。");
  else if (new Uint8Array(firstDigest).every((byte, index) => byte === new Uint8Array(secondDigest)[index])) input.setCustomValidity("请选择内容不同的两张 PNG 图片。");
  if (input.validationMessage) { if (report) input.reportValidity(); return undefined; }
  return files;
}
function buildQQCapabilityTests(id: string): HTMLElement {
  const section = document.createElement("section"); section.className = "capability-tests";
  const introduction = document.createElement("p"); introduction.textContent = "主动消息可能受平台限制；发送前需要确认，HTTP 成功不代表客户端已展示。";
  introduction.className = "capability-introduction";
  const interfaceNotes = document.createElement("details"); interfaceNotes.className = "capability-interface-notes";
  const interfaceSummary = document.createElement("summary"); interfaceSummary.textContent = "接口说明";
  const interfaceContent = document.createElement("div");
  const link = (label: string, href: string) => { const a = document.createElement("a"); a.href = href; a.target = "_blank"; a.rel = "noopener noreferrer"; a.textContent = label; return a; };
  const streamInfo = document.createElement("p"); streamInfo.textContent = "私聊使用 QQ C2C stream_messages；群聊使用实验性、未验证候选路径 POST /v2/groups/{group_openid}/stream_messages。候选路径的 400、403、404 仅代表本次请求结果，不代表平台整体能力。流式每帧间隔至少 300ms，首帧失败即结束，不重试。";
  const sourceLinks = document.createElement("p"); sourceLinks.className = "capability-sources";
  sourceLinks.append(link("QQ 发送接口文档", "https://github.com/tencent-connect/bot-docs/blob/main/docs/develop/api-v2/server-inter/message/send-receive/send.md"), document.createTextNode(" · "), link("SDK 流式说明", "https://github.com/tencent-connect/qqbot-nodejs/blob/main/USAGE.md"), document.createTextNode(" · "), link("富媒体文档", "https://github.com/tencent-connect/bot-docs/blob/main/docs/develop/api-v2/server-inter/message/send-receive/rich-media.md"));
  interfaceContent.append(streamInfo, sourceLinks); interfaceNotes.append(interfaceSummary, interfaceContent);
  const targetPanel = document.createElement("div"); targetPanel.className = "capability-target-panel";
  const targetHeading = document.createElement("div"); targetHeading.className = "capability-target-heading";
  const targetsHeading = document.createElement("h3"); targetsHeading.textContent = "最近接收的测试目标";
  const note = document.createElement("p"); note.textContent = "目标仅来自本次运行实际收到的消息；主动模式也使用已知目标。";
  targetHeading.append(targetsHeading, note);
  type Target = { id: string; scope: "private" | "group"; receivedAt: string };
  type FrameResult = { index: number; inputState: number; state: string; httpStatus?: number; businessCode?: string; responseId?: string };
  type StageResult = { stage: "direct_send" | "upload" | "send"; state: string; httpStatus?: number; businessCode?: string; message?: string; messageIdReturned?: boolean };
  type ImageUploadResult = { image: 1 | 2; phase?: string; state: string; httpStatus?: number; businessCode?: string; message?: string; imageId?: string };
  type Result = { state: "success" | "partial_success" | "rejected" | "network_failure" | "unknown_outcome" | "unavailable"; interface: string; requestedAt: string; stage: string; httpStatus?: number; businessCode?: string; message?: string; serverAccepted: boolean; clientReceived: "unconfirmed"; mode?: "active" | "passive"; stream?: boolean; frameCount?: number; streamMsgId?: string; durationMs?: number; completion?: string; frames?: FrameResult[]; stages?: StageResult[]; imageUploads?: ImageUploadResult[]; messageIdReturned?: boolean; messageId?: string; requestMessageId?: string };
  let entries: Target[] = []; let busy = false;
  const targetControls = document.createElement("div"); targetControls.className = "capability-target-controls";
  const targetSelects = new Map<Target["scope"], HTMLSelectElement>();
  const emptyTargetLabel = (scope: Target["scope"]) => scope === "private" ? "暂无已接收的私聊消息" : "暂无已接收的群聊 @消息";
  for (const scope of ["private", "group"] as const) {
    const selectLabel = document.createElement("label"); selectLabel.className = "capability-select"; selectLabel.append(document.createTextNode(scope === "private" ? "私聊目标" : "群聊目标"));
    const select = document.createElement("select"); select.setAttribute("aria-label", scope === "private" ? "私聊测试目标" : "群聊测试目标");
    const placeholder = document.createElement("option"); placeholder.value = ""; placeholder.textContent = emptyTargetLabel(scope);
    select.append(placeholder); select.disabled = true;
    selectLabel.append(select); targetSelects.set(scope, select);
    select.addEventListener("change", updateTargets); targetControls.append(selectLabel);
  }
  const targetStatus = document.createElement("p"); targetStatus.className = "capability-target-status"; targetStatus.setAttribute("role", "status");
  const refresh = extensionButton("刷新测试目标");
  refresh.classList.add("capability-refresh");
  targetControls.append(refresh); targetPanel.append(targetHeading, targetControls, targetStatus);
  const list = document.createElement("div"); list.className = "capability-test-list";
  const tests: { kind: string; scope: Target["scope"]; mode: "active" | "passive"; media: boolean; button: HTMLButtonElement; result: HTMLElement; streamToggle?: HTMLInputElement; streamSupported: boolean; streamNotice?: HTMLElement; scopeSelect?: HTMLSelectElement; experiment?: "direct" | "empty-content" | "markdown" | "markdown-local"; observation?: HTMLSelectElement; imageUrl1?: HTMLInputElement; imageUrl2?: HTMLInputElement; imageFiles?: HTMLInputElement }[] = [];
  function selectedTarget(scope: Target["scope"]): Target | undefined { const select = targetSelects.get(scope); return entries.find((entry) => entry.scope === scope && entry.id === select?.value); }
  function updateTargets(): void {
    const selectedByScope = { private: selectedTarget("private"), group: selectedTarget("group") };
    const scopeStatus = (["private", "group"] as const).map((scope) => {
      const target = selectedByScope[scope];
      const label = scope === "private" ? "私聊" : "群聊";
      if (!target) return `${label}：先${scope === "private" ? "向机器人发送私聊消息" : "在群聊中 @机器人"}`;
      return `${label}：已选择测试目标`;
    });
    targetStatus.textContent = `${scopeStatus.join(" · ")}。`;
    for (const test of tests) {
      const selected = selectedByScope[test.scope];
      const streaming = test.streamToggle?.checked ?? false;
      test.button.disabled = busy || !selected || (streaming && !test.streamSupported);
      if (test.streamNotice) test.streamNotice.hidden = !streaming;
    }
  }
  function refreshTargets(): void {
    refresh.disabled = true; targetStatus.textContent = "正在读取目标…";
    void extensionRequest(`/api/v1/extensions/${encodeURIComponent(id)}/capability-targets`).then((value) => {
      const current = { private: targetSelects.get("private")!.value, group: targetSelects.get("group")!.value };
      entries = (value as { targets: Target[] }).targets.slice().reverse();
      for (const scope of ["private", "group"] as const) {
        const select = targetSelects.get(scope)!; select.replaceChildren();
        const scoped = entries.filter((target) => target.scope === scope);
        if (!scoped.length) {
          const placeholder = document.createElement("option"); placeholder.value = ""; placeholder.textContent = emptyTargetLabel(scope);
          select.append(placeholder);
        }
        for (const [index, target] of scoped.entries()) {
          const option = document.createElement("option"); option.value = target.id;
          option.textContent = `${new Date(target.receivedAt).toLocaleTimeString()} · 消息 ${index + 1}`; select.append(option);
        }
        select.disabled = scoped.length === 0;
        if (scoped.some((target) => target.id === current[scope])) select.value = current[scope];
      }
      updateTargets();
    }).catch((error: unknown) => { targetStatus.textContent = error instanceof Error ? error.message : "无法读取测试目标。"; }).finally(() => { refresh.disabled = false; });
  }
  refresh.addEventListener("click", refreshTargets);
  const scenarios = [
    { kind: "private-text", title: "私聊主动", scope: "private", mode: "active", media: false, streamSupported: true, warning: "主动消息可能受平台限制。", streamReason: "POST /v2/users/{openid}/stream_messages；主动模式不发送 msg_id 或 event_id。" },
    { kind: "private-text", title: "私聊被动", scope: "private", mode: "passive", media: false, streamSupported: true, warning: "被动消息使用所选真实私聊入站目标。", streamReason: "POST /v2/users/{openid}/stream_messages；被动模式使用真实 msg_id 和 event_id。" },
    { kind: "group-text", title: "群聊主动", scope: "group", mode: "active", media: false, streamSupported: true, warning: "主动消息可能受平台限制。", streamReason: "实验性、未验证候选接口：POST /v2/groups/{group_openid}/stream_messages；主动模式不发送 msg_id 或 event_id。" },
    { kind: "group-text", title: "群聊被动", scope: "group", mode: "passive", media: false, streamSupported: true, warning: "被动消息使用所选真实群聊入站目标。", streamReason: "实验性、未验证候选接口：POST /v2/groups/{group_openid}/stream_messages；被动模式使用真实 msg_id 和 event_id。" },
    { kind: "private-file", title: "私聊被动 TXT 文件", scope: "private", mode: "passive", media: true, streamSupported: false, warning: "普通文件在公开文档中标记为暂未开放。" },
    { kind: "group-file", title: "群聊被动 TXT 文件", scope: "group", mode: "passive", media: true, streamSupported: false, warning: "普通文件在公开文档中标记为暂未开放。" },
    { kind: "private-png", title: "私聊被动 PNG 图片", scope: "private", mode: "passive", media: true, streamSupported: false, warning: "实际能力取决于机器人权限和平台返回。" },
    { kind: "group-png", title: "群聊被动 PNG 图片", scope: "group", mode: "passive", media: true, streamSupported: false, warning: "实际能力取决于机器人权限和平台返回。" },
    { kind: "png-direct", title: "图片直接发送（srv_send_msg=true）", scope: "private", selectScope: true, mode: "active", media: true, experiment: "direct", streamSupported: false, warning: "会主动发送图片，可能消耗主动消息额度。" },
    { kind: "png-empty-content", title: "图片空 Content（content=\"\"）", scope: "private", selectScope: true, mode: "passive", media: true, experiment: "empty-content", streamSupported: false, warning: "仅对本次实验使用空 content；平台拒绝时不会回退为空格。" },
    { kind: "markdown-multi-image", title: "Markdown 多图", scope: "private", selectScope: true, mode: "passive", media: true, experiment: "markdown", streamSupported: false, warning: "使用真实入站消息被动回复；图片 URL 会随 Markdown 请求发送给 QQ 平台。" },
    { kind: "markdown-local-multi-image", title: "Markdown 本地多图", scope: "private", selectScope: true, mode: "passive", media: true, experiment: "markdown-local", streamSupported: false, warning: "选择两张 PNG 后上传至 QQ 官方图片素材库，并被动发送一条 Markdown 消息。单张上限 10 MB。" },
  ] as const;
  for (const scenario of scenarios) {
    const { kind, title, mode, media, streamSupported, warning } = scenario;
    let scope: Target["scope"] = scenario.scope;
    const experiment = "experiment" in scenario ? scenario.experiment : undefined;
    const streamReason = "streamReason" in scenario ? scenario.streamReason : "";
    const row = document.createElement("article"); row.className = "capability-test";
    const header = document.createElement("div"); header.className = "capability-test-header";
    const name = document.createElement("strong"); name.textContent = title;
    const modeLabel = document.createElement("span"); modeLabel.className = "capability-test-mode"; modeLabel.textContent = `${scope === "private" ? "私聊" : "群聊"} · ${mode === "passive" ? "被动" : "主动"}`;
    header.append(name, modeLabel);
    const details = document.createElement("p"); details.textContent = warning;
    const controls = document.createElement("div"); controls.className = "capability-test-controls";
    let scopeSelect: HTMLSelectElement | undefined;
    if ("selectScope" in scenario) {
      const scopeLabel = document.createElement("label"); scopeLabel.className = "capability-select"; scopeLabel.append(document.createTextNode("目标类型"));
      scopeSelect = document.createElement("select"); scopeSelect.setAttribute("aria-label", `${title}目标类型`);
      for (const [value, label] of [["private", "私聊"], ["group", "群聊"]] as const) { const option = document.createElement("option"); option.value = value; option.textContent = label; scopeSelect.append(option); }
      scopeSelect.value = scope; scopeLabel.append(scopeSelect); controls.append(scopeLabel);
    }
    let imageUrl1: HTMLInputElement | undefined; let imageUrl2: HTMLInputElement | undefined;
    let imageFiles: HTMLInputElement | undefined;
    if (experiment === "markdown") {
      for (const [number, labelText] of [[1, "图片 URL 1"], [2, "图片 URL 2"]] as const) {
        const label = document.createElement("label"); label.className = "capability-select"; label.append(document.createTextNode(labelText));
        const input = document.createElement("input"); input.type = "url"; input.required = true; input.maxLength = 2048; input.setAttribute("autocomplete", "url"); input.spellcheck = false; input.placeholder = "https://…"; input.setAttribute("aria-label", `${title} ${labelText}`);
        label.append(input); controls.append(label);
        if (number === 1) imageUrl1 = input; else imageUrl2 = input;
      }
    }
    if (experiment === "markdown-local") {
      const label = document.createElement("label"); label.className = "capability-select capability-file-input"; label.append(document.createTextNode("选择两张不同的 PNG（单张不超过 10 MB）"));
      imageFiles = document.createElement("input"); imageFiles.type = "file"; imageFiles.accept = "image/png,.png"; imageFiles.multiple = true; imageFiles.required = true; imageFiles.setAttribute("aria-label", "选择两张 PNG 图片");
      label.append(imageFiles); controls.append(label);
    }
    let streamToggle: HTMLInputElement | undefined; let streamNotice: HTMLElement | undefined;
    if (!media) {
      const streamLabel = document.createElement("label"); streamLabel.className = "capability-stream-toggle";
      streamLabel.setAttribute("aria-label", `${title}：启用流式`);
      streamToggle = document.createElement("input"); streamToggle.type = "checkbox";
      const toggleText = document.createElement("span"); toggleText.textContent = "启用流式";
      streamLabel.append(streamToggle, toggleText); controls.append(streamLabel);
      streamNotice = document.createElement("p"); streamNotice.className = "capability-stream-note"; streamNotice.textContent = streamReason; streamNotice.hidden = true;
      streamToggle.addEventListener("change", updateTargets);
    }
    const result = document.createElement("div"); result.className = "capability-test-result"; result.dataset.state = "untested"; result.setAttribute("role", "status"); result.setAttribute("aria-live", "polite");
    const resultTitle = document.createElement("strong"); resultTitle.className = "capability-result-title"; resultTitle.textContent = "未测试"; result.append(resultTitle);
    let observation: HTMLSelectElement | undefined;
    if (experiment) {
      const observationLabel = document.createElement("label"); observationLabel.className = "capability-select capability-observation"; observationLabel.append(document.createTextNode("客户端观察（手动记录）"));
      observation = document.createElement("select"); observation.setAttribute("aria-label", `${title}客户端观察结果`);
      const choices = experiment === "markdown-local"
        ? [["unchecked", "尚未检查"], ["two", "同一条消息成功显示两张图片"], ["split", "两张图片显示为不同消息"], ["one", "只显示一张图片"], ["markdown", "Markdown 可见但图片无法加载"], ["rejected", "消息被平台拒绝"]] as const
        : experiment === "markdown"
        ? [["unchecked", "尚未检查"], ["two", "同一条消息显示两张图片"], ["one", "只显示一张图片"], ["source", "显示 Markdown 源代码"], ["none", "图片均未显示"], ["missing", "未收到消息"]] as const
        : [["unchecked", "尚未检查"], ["normal", "图片正常显示，无额外空格"], ["space", "图片显示，但附带空格"], ["missing", "没有收到图片"]] as const;
      for (const [value, label] of choices) { const option = document.createElement("option"); option.value = value; option.textContent = label; observation.append(option); }
      observationLabel.append(observation);
    }
    const button = extensionButton("执行测试"); button.setAttribute("aria-label", `执行${title}`);
    const dialog = document.createElement("dialog"); dialog.className = "setup-dialog capability-confirm"; dialog.setAttribute("aria-label", `确认${title}`);
    const confirmation = document.createElement("p");
    const confirmActions = document.createElement("div"); confirmActions.className = "extension-actions";
    const cancel = extensionButton("取消"); const confirm = extensionButton("确认发送");
    const feedback = document.createElement("p");
    feedback.className = "capability-confirm-feedback";
    confirmActions.append(cancel, confirm); dialog.append(confirmation, feedback, confirmActions);
    const notice = modalNotice(dialog, feedback);
    let pendingTarget: Target | undefined;
    let pendingLocalFiles: File[] | undefined;
    cancel.addEventListener("click", () => closeModal(dialog));
    const test = { kind, scope, mode: mode as "active" | "passive", media, button, result, streamSupported, ...(streamToggle ? { streamToggle } : {}), ...(streamNotice ? { streamNotice } : {}), ...(scopeSelect ? { scopeSelect } : {}), ...(experiment ? { experiment } : {}), ...(observation ? { observation } : {}), ...(imageUrl1 ? { imageUrl1 } : {}), ...(imageUrl2 ? { imageUrl2 } : {}), ...(imageFiles ? { imageFiles } : {}) };
    tests.push(test);
    scopeSelect?.addEventListener("change", () => { scope = scopeSelect!.value as Target["scope"]; test.scope = scope; updateTargets(); });
    button.addEventListener("click", async () => {
      const target = selectedTarget(test.scope); if (!target || busy || button.disabled) return;
      if (test.experiment === "markdown" && (!test.imageUrl1?.reportValidity() || !test.imageUrl2?.reportValidity())) return;
      const selectedFiles = test.experiment === "markdown-local" ? await validateLocalPngSelection(test.imageFiles!) : undefined;
      if (test.experiment === "markdown-local" && !selectedFiles) return;
      const targetLabel = targetSelects.get(scope)?.selectedOptions[0]?.textContent ?? title;
      pendingTarget = target;
      pendingLocalFiles = selectedFiles;
      const streaming = streamToggle?.checked ?? false;
      const localFiles = selectedFiles ?? [];
      const parameters = experiment === "direct" ? "请求摘要：POST /files，file_type=1、srv_send_msg=true，不带 msg_id；只调用一次。" : experiment === "empty-content" ? "请求摘要：POST /files 获取 file_info，再 POST /messages，msg_type=7、content=空字符串，使用真实入站 msg_id。" : experiment === "markdown" ? `请求摘要：POST /messages，msg_type=2，使用真实入站 msg_id 和新序号。\n图片 1：${imageUrl1!.value}\n图片 2：${imageUrl2!.value}\n将把这两个图片 URL 提交给 QQ 平台。` : experiment === "markdown-local" ? `请求摘要：上传两张 PNG 到 QQ 图片素材库（prepare → 预签名 PUT → complete），随后 POST /messages，msg_type=2，使用真实入站 msg_id 和新序号。\n图片 1：${(localFiles[0]!.size / 1024 / 1024).toFixed(2)} MB\n图片 2：${(localFiles[1]!.size / 1024 / 1024).toFixed(2)} MB\n每张图片将传给 QQ 官方平台。` : "";
      confirmation.textContent = `确认向${targetLabel}执行“${title}”？${parameters}这会向 QQ 平台提交真实请求。${warning}`;
      if (!dialog.isConnected || row.closest("[hidden]")) return;
      confirm.hidden = false;
      cancel.textContent = "取消";
      openModal(dialog, { onClose: () => { pendingTarget = undefined; pendingLocalFiles = undefined; } }); cancel.focus();
    });
    confirm.addEventListener("click", async () => {
      const target = pendingTarget;
      if (!dialog.open || !target || busy) return;
      const dialogFeedback = notice.capture();
      if (test.experiment === "markdown-local") {
        const selectedFiles = await validateLocalPngSelection(test.imageFiles!, false);
        if (!dialogFeedback.active() || pendingTarget !== target || busy) return;
        if (!selectedFiles) {
          dialogFeedback.show(test.imageFiles!.validationMessage || "无法读取选中的图片。", "error");
          return;
        }
        pendingLocalFiles = selectedFiles;
      }
      pendingTarget = undefined;
      busy = true; updateTargets(); result.dataset.state = "testing"; resultTitle.textContent = "测试中…";
      const streaming = streamToggle?.checked ?? false;
      const requestScope = test.scope;
      const requestKind = experiment === "direct" ? `${requestScope}-png-direct` : experiment === "empty-content" ? `${requestScope}-png-empty-content` : experiment === "markdown" ? `${requestScope}-markdown-multi-image` : experiment === "markdown-local" ? `${requestScope}-markdown-local-multi-image` : kind;
      let requestBody: unknown = { targetId: target.id, kind: requestKind, mode, stream: streaming, requestId: crypto.randomUUID(), ...(experiment === "markdown" ? { imageUrl1: imageUrl1!.value, imageUrl2: imageUrl2!.value } : {}) };
      if (experiment === "markdown-local") {
        const form = new FormData(); form.set("targetId", target.id); form.set("kind", requestKind); form.set("mode", mode); form.set("requestId", crypto.randomUUID());
        form.set("image1", pendingLocalFiles![0]!); form.set("image2", pendingLocalFiles![1]!); requestBody = form; pendingLocalFiles = undefined;
      }
      confirm.hidden = true;
      cancel.textContent = "关闭";
      cancel.focus({ preventScroll: true });
      dialogFeedback.show("测试中…");
      void extensionRequest(`/api/v1/extensions/${encodeURIComponent(id)}/capability-test`, requestBody).then((data) => {
        const value = (data as { result: Result }).result;
        const states: Record<Result["state"], string> = { success: streaming ? "成功完成流式协议" : "请求成功", partial_success: "部分帧成功", rejected: value.httpStatus === 404 && streaming && requestScope === "group" ? "候选接口返回 404" : "平台拒绝", network_failure: "网络失败", unknown_outcome: "请求结果未知", unavailable: "未执行" };
        dialogFeedback.show(states[value.state], value.state === "success" ? "ok" : "error");
        result.dataset.state = value.state;
        result.replaceChildren();
        const heading = document.createElement("strong"); heading.className = "capability-result-title"; heading.textContent = states[value.state]; result.append(heading);
        const summary = document.createElement("p"); summary.className = "capability-result-summary"; summary.textContent = `${requestScope === "private" ? "私聊" : "群聊"} · ${experiment === "direct" ? "主动" : mode === "passive" ? "被动" : "主动"} · ${experiment ? title : streaming ? `流式 · ${value.frameCount ?? 0} 帧` : "普通文本"} · ${value.durationMs === undefined ? "耗时未知" : `${value.durationMs} ms`} · 客户端展示未确认`;
        result.append(summary);
        const diagnostic = document.createElement("details"); diagnostic.className = "capability-result-details";
        const diagnosticSummary = document.createElement("summary"); diagnosticSummary.textContent = "请求诊断";
        const diagnosticList = document.createElement("dl");
          const localSendState = experiment === "markdown-local" ? (value.stage === "send" ? (value.state === "success" ? "成功响应" : value.state === "rejected" ? "平台拒绝" : value.state === "unknown_outcome" ? "请求结果未知" : "发送失败") : "未发送") : undefined;
        const safeTargetMessage = value.stage === "target" && value.state === "unavailable" ? "所选目标当前不可用，请刷新测试目标后重试。" : value.message ?? "无";
        const fields: [string, string][] = [["接口", value.interface], ...(localSendState ? [["Markdown 发送状态", localSendState] as [string, string]] : []), ["请求时间", new Date(value.requestedAt).toLocaleString()], ["请求耗时", value.durationMs === undefined ? "未知" : `${value.durationMs} ms`], ["阶段", value.stage], ["HTTP", value.httpStatus === undefined ? (value.serverAccepted ? "状态缺失" : "无响应") : String(value.httpStatus)], ["QQ 业务码", value.businessCode ?? "无"], ...(value.requestMessageId ? [["入站消息 ID", value.requestMessageId] as [string, string]] : []), ...(value.messageId ? [["返回消息 ID", value.messageId] as [string, string]] : []), ["响应含消息 ID", value.messageIdReturned === undefined ? "不适用" : value.messageIdReturned ? "是" : "否"], ["客户端收到", value.clientReceived === "unconfirmed" ? "未确认" : "未知"], ["流式 ID", value.streamMsgId ?? "无"], ["完成状态", value.completion ?? (value.serverAccepted ? "请求已接受" : "未开始")], ["错误信息", safeTargetMessage]];
        for (const [label, text] of fields) { const line = document.createElement("div"); const term = document.createElement("dt"); term.textContent = label; const valueNode = document.createElement("dd"); valueNode.textContent = text; line.append(term, valueNode); diagnosticList.append(line); }
        diagnostic.append(diagnosticSummary, diagnosticList);
        if (value.stages?.length) {
          const stageList = document.createElement("ol"); stageList.className = "capability-frame-list";
          for (const item of value.stages) { const line = document.createElement("li"); line.textContent = `${item.stage === "direct_send" ? "富媒体直接发送" : item.stage === "upload" ? "上传" : "消息发送"} · ${item.state === "success" ? "成功响应" : item.state === "rejected" ? "平台拒绝" : item.state === "unknown_outcome" ? "结果未知" : "网络失败"} · HTTP ${item.httpStatus ?? "无响应"}${item.businessCode ? ` · QQ 业务码 ${item.businessCode}` : ""}${item.message ? ` · ${item.message}` : ""}`; stageList.append(line); }
          const stageHeading = document.createElement("p"); stageHeading.className = "capability-frame-heading"; stageHeading.textContent = "请求阶段"; diagnostic.append(stageHeading, stageList);
        }
        if (value.imageUploads?.length) {
          const uploadList = document.createElement("ol"); uploadList.className = "capability-frame-list";
          for (const item of value.imageUploads) {
            const state = item.state === "success" ? "成功" : item.state === "not_started" ? "未开始" : item.state === "unknown_outcome" ? "结果未知" : item.state === "network_failure" ? "网络失败" : "平台拒绝";
            const phase = item.phase === "prepare" ? "申请素材上传" : item.phase === "put" ? "预签名上传" : item.phase === "complete" ? "完成素材登记" : "";
            const line = document.createElement("li"); line.textContent = `图片 ${item.image} · ${phase || "素材上传"} · ${state}${item.httpStatus === undefined ? "" : ` · HTTP ${item.httpStatus}`}${item.businessCode ? ` · QQ 业务码 ${item.businessCode}` : ""}${item.imageId ? ` · image_id ${item.imageId}` : ""}${item.message ? ` · ${item.message}` : ""}`; uploadList.append(line);
          }
          const uploadHeading = document.createElement("p"); uploadHeading.className = "capability-frame-heading"; uploadHeading.textContent = "图片素材上传"; diagnostic.append(uploadHeading, uploadList);
        }
        if (value.frames?.length) {
          const frames = document.createElement("ol"); frames.className = "capability-frame-list";
          for (const frame of value.frames) { const item = document.createElement("li"); item.textContent = `帧 ${frame.index + 1} · ${frame.inputState === 10 ? "完成" : "更新"} · ${frame.state === "success" ? "请求成功" : frame.state === "rejected" ? "平台拒绝" : frame.state === "unknown_outcome" ? "结果未知" : "网络失败"} · HTTP ${frame.httpStatus ?? "未提供"}${frame.businessCode ? ` · QQ 业务码 ${frame.businessCode}` : ""}${frame.responseId ? ` · 响应 ID ${frame.responseId}` : ""}`; frames.append(item); }
          const frameHeading = document.createElement("p"); frameHeading.className = "capability-frame-heading"; frameHeading.textContent = `流式帧（${value.frames.length}）`;
          diagnostic.append(frameHeading, frames);
        }
        result.append(diagnostic);
        if (value.httpStatus === 404 && streaming && requestScope === "group") {
          const note = document.createElement("p"); note.className = "capability-result-summary"; note.textContent = "该候选路径返回 404；这不能证明 QQ 平台不存在其他群聊流式能力。"; result.append(note);
        }
      }).catch((error: unknown) => {
        const message = error instanceof Error ? error.message : "请求失败";
        dialogFeedback.show(message, "error");
        result.dataset.state = "network_failure";
        resultTitle.textContent = message === "无法连接 Stardust 服务端。" ? "请求结果未知" : "不可执行";
        const detail = document.createElement("p"); detail.className = "capability-result-summary"; detail.textContent = message === "无法连接 Stardust 服务端。" ? `${message}发送状态未知，请先检查 QQ 客户端。` : message; result.replaceChildren(resultTitle, detail);
      }).finally(() => { busy = false; updateTargets(); });
    });
    controls.append(button); row.append(header, details, ...(streamNotice ? [streamNotice] : []), controls, result, ...(observation ? [observation.parentElement!] : []), dialog); list.append(row);
  }
  const lead = document.createElement("div"); lead.className = "capability-lead";
  lead.append(introduction, interfaceNotes);
  section.append(lead, targetPanel, list);
  updateTargets(); queueMicrotask(refreshTargets);
  return section;
}
async function extensionAction(id: string, action: string, body: unknown, feedback: HTMLElement = extensionFeedback): Promise<boolean> {
  if (extensionsBusy) return false;
  extensionsBusy = true; feedback.textContent = "正在处理…";
  try {
    await extensionRequest(`/api/v1/extensions/${encodeURIComponent(id)}/${action}`, body);
    feedback.textContent = "操作已完成。";
    await refreshExtensions();
    return true;
  } catch (error) { feedback.textContent = error instanceof Error ? error.message : "操作失败。"; return false; }
  finally { extensionsBusy = false; }
}

function createStatusBadge(initial: StatusSpec): StatusBadgeHandle {
  const element = document.createElement("span");
  element.className = "sd-status";
  element.setAttribute("role", "status");
  const mark = document.createElement("span");
  mark.className = "sd-status-mark";
  mark.setAttribute("aria-hidden", "true");
  const label = document.createElement("span");
  label.className = "sd-status-label";
  const sep = document.createElement("span");
  sep.className = "sd-status-sep";
  sep.setAttribute("aria-hidden", "true");
  sep.textContent = "·";
  const detail = document.createElement("span");
  detail.className = "sd-status-detail";
  element.append(mark, label, sep, detail);
  const update = (spec: StatusSpec): void => {
    element.dataset.tone = spec.tone;
    label.textContent = spec.label;
    detail.textContent = spec.detail ?? "";
    sep.hidden = !spec.detail;
    detail.hidden = !spec.detail;
  };
  update(initial);
  return { element, update };
}

function resolveExtensionStatus(item: ExtensionView): StatusSpec {
  if (item.state === "pending_migration" || item.migration?.status === "pending_migration") {
    return { tone: "unconfigured", label: "待迁移", detail: "已暂停旧运行实例" };
  }
  if (!item.installed) {
    return { tone: "unconfigured", label: "未装载", detail: item.bundled ? "随发行包分发" : "可安装星核" };
  }
  const missingRequired = item.fields.some((field) => field.required && !field.configured);
  if (!item.enabled) {
    return missingRequired
      ? { tone: "unconfigured", label: "已停用", detail: "待配置参数" }
      : { tone: "disabled", label: "已停用", detail: "未启动" };
  }
  if (item.state === "error") {
    return { tone: "error", label: "运行异常", detail: "请检查配置或诊断" };
  }
  if (item.state === "starting") {
    return { tone: "pending", label: "启动中", detail: item.channel ? "正在初始化网关" : "正在加载运行实例" };
  }
  if (item.state === "degraded") {
    const detail = item.channel && !item.channel.available
      ? (item.channel.state === "connecting" ? "渠道重连中" : "渠道未连接")
      : "部分能力受限";
    return { tone: "pending", label: "受限运行", detail };
  }
  if (item.state === "running") {
    if (item.channel && !item.channel.available) {
      return { tone: "pending", label: "已加载", detail: item.channel.state === "connecting" ? "渠道连接中" : "渠道不可用" };
    }
    if (item.error) {
      return { tone: "pending", label: "运行中", detail: "存在运行告警" };
    }
    return { tone: "connected", label: "运行中", detail: item.channel?.available ? "渠道在线" : "能力就绪" };
  }
  return { tone: "disabled", label: "已停止", detail: "未加载" };
}

function inferredCapabilityKinds(item: ExtensionView): ("channel" | "tool" | "skill" | "prompt" | "lifecycle")[] {
  if (item.capabilityKinds?.length) return item.capabilityKinds;
  const kinds: ("channel" | "tool" | "skill" | "prompt" | "lifecycle")[] = [];
  if (item.channel) kinds.push("channel");
  if (item.tools.length) kinds.push("tool");
  if (item.skills.length) kinds.push("skill");
  if (item.prompts?.length) kinds.push("prompt");
  if (item.lifecycles?.length) kinds.push("lifecycle");
  return kinds;
}

const CAPABILITY_KIND_LABELS: Record<string, string> = {
  channel: "Channel",
  tool: "Tool",
  skill: "Skill",
  prompt: "Prompt",
  lifecycle: "Lifecycle",
};

function starcoreCompositionLabel(item: ExtensionView): string {
  const kinds = inferredCapabilityKinds(item);
  const comp = kinds.length
    ? kinds.map((k) => CAPABILITY_KIND_LABELS[k] ?? k).join(" + ")
    : "基础星核";
  const origin = item.builtin ? "核心内置" : item.bundled ? "随包分发" : "扩展星核";
  return `${comp} · ${origin}`;
}

function renderCapabilityStrip(container: HTMLElement, item: ExtensionView): void {
  container.replaceChildren();
  const chips: { text: string; state: "available" | "degraded" | "unavailable" }[] = [];
  if (item.channel) {
    const state = item.channel.available
      ? "available"
      : item.enabled && item.installed
        ? "degraded"
        : "unavailable";
    const statusText = item.channel.available
      ? "可用"
      : item.state === "pending_migration"
        ? "待迁移"
        : item.channel.state === "connecting"
          ? "连接中"
          : item.enabled
            ? "未连接"
            : "停用";
    chips.push({ text: `Channel · ${statusText}`, state });
  }
  if (item.tools.length) {
    const availCount = item.tools.filter((t) => t.available).length;
    const enCount = item.tools.filter((t) => t.enabled).length;
    chips.push({
      text: `Tool ${availCount}/${item.tools.length} 可用`,
      state: availCount > 0 ? "available" : enCount > 0 && item.enabled ? "degraded" : "unavailable",
    });
  }
  if (item.skills.length) {
    const availCount = item.skills.filter((s) => s.available).length;
    chips.push({
      text: `Skill ${availCount}/${item.skills.length} 可用`,
      state: availCount > 0 ? "available" : item.enabled ? "degraded" : "unavailable",
    });
  }
  if (item.prompts?.length) {
    const availCount = item.prompts.filter((p) => p.available).length;
    chips.push({
      text: `Prompt ${availCount}/${item.prompts.length} 可用`,
      state: availCount > 0 ? "available" : item.enabled ? "degraded" : "unavailable",
    });
  }
  if (item.lifecycles?.length) {
    const availCount = item.lifecycles.filter((l) => l.available).length;
    chips.push({
      text: `Lifecycle ${availCount}/${item.lifecycles.length}`,
      state: availCount > 0 ? "available" : "unavailable",
    });
  }
  container.hidden = chips.length === 0;
  for (const chip of chips) {
    const span = document.createElement("span");
    span.className = "starcore-cap-chip";
    span.dataset.state = chip.state;
    span.textContent = chip.text;
    container.append(span);
  }
}

function extensionPath(id: string): string { return `/extensions/installed/${id}`; }
function starcoreIconKind(id: string): string {
  if (id === "web-chat") return "starcore-web";
  if (id === "qq-bot") return "starcore-qq";
  if (id === "navigation-test-star") return "starcore-diagnostic";
  return "extension";
}
function extensionIcon(kind: string): SVGSVGElement {
  const paths: Record<string, string[]> = {
    "starcore-web": ["M3 5h18v14H3z", "M3 9h18", "M7 13h4", "M7 16h8"],
    "starcore-qq": ["M4 5h11v9H8.5L4 17.5V5z", "M16 9h4v9.5L16.5 16H12v-2", "M8 9.5h3"],
    "starcore-diagnostic": ["M4 15.5l8 3.5 8-3.5", "M4 11.5l8 3.5 8-3.5", "M12 4L4 7.5 12 11l8-3.5L12 4z"],
    extension: ["M6 6h12v12H6z", "M9 3v3M15 3v3M9 18v3M15 18v3M3 9h3M3 15h3M18 9h3M18 15h3", "M10 10h4v4h-4z"],
    config: ["M4 7h16M4 17h16", "M8 4h3v6H8zM13 14h3v6h-3z"],
    capabilities: ["M3 12h4l2.5-6 5 12 2.5-6H21"],
    tools: ["M4 8h6V5h4v3h6v8h-6v3h-4v-3H4z", "M9 12h6"],
    skills: ["M4 5h7v6H4zM13 5h7v6h-7zM4 13h7v6H4z", "M16.5 14v4M14.5 16h4"],
    "context-scopes": ["M4 6h16v5H4zM4 13h10v5H4z", "M17 13.5v4M15 15.5h4"],
    storage: ["M4 5.5h16v5.5H4zM4 13h16v5.5H4z", "M7.5 8.2h.01M7.5 15.7h.01M11 8.2h6M11 15.7h6"],
    "web-prompt": ["M5 4h14v16H5z", "M8 9h8M8 13h8M8 17h5"],
    prompts: ["M5 4h14v16H5z", "M8 9h8M8 13h8M8 17h5"],
  };
  const icon = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  icon.setAttribute("viewBox", "0 0 24 24"); icon.setAttribute("aria-hidden", "true"); icon.classList.add("extension-icon");
  const iconKind = kind === "web-tools" ? "tools" : kind === "qq-capabilities" ? "capabilities" : kind;
  for (const d of paths[iconKind] ?? paths.extension!) {
    const path = document.createElementNS("http://www.w3.org/2000/svg", "path"); path.setAttribute("d", d); icon.append(path);
  }
  return icon;
}
function extensionLink(label: string, path: string, className = "extension-link"): HTMLAnchorElement {
  return createPageLink({ label, path }, location.hash.slice(1), className);
}

function createPanelSection(kicker: string, title: string, description: string, wide = false): { section: HTMLElement; body: HTMLElement } {
  const section = document.createElement("section");
  section.className = "sd-panel-section";
  const heading = document.createElement("div");
  heading.className = "sd-panel-heading";
  const label = document.createElement("span");
  label.className = "small-label";
  label.textContent = kicker;
  const h2 = document.createElement("h2");
  h2.textContent = title;
  const copy = document.createElement("p");
  copy.textContent = description;
  heading.append(label, h2, copy);
  const body = document.createElement("div");
  body.className = wide ? "sd-panel-body is-wide" : "sd-panel-body";
  section.append(heading, body);
  return { section, body };
}

function configPage(item: ExtensionView, ui: ExtensionUI): HTMLElement {
  const stack = document.createElement("div");
  stack.className = "sd-panel-stack";
  const feedback = document.createElement("p");
  feedback.className = "starcore-feedback";
  feedback.setAttribute("role", "status");
  feedback.setAttribute("aria-live", "polite");

  const runtimeSection = createPanelSection(
    "01 / RUNTIME",
    "运行状态与实例控制",
    item.state === "pending_migration"
      ? "此星核当前处于待迁移状态，历史配置与持久数据完整保留，旧运行实例已安全隔离。"
      : item.channel
        ? "控制此星核运行实例及其所声明的能力生命周期。"
        : "控制此无渠道能力星核的加载、运行世代与停用撤销状态。",
  );
  const statusBadge = createStatusBadge(resolveExtensionStatus(item));
  ui.statuses.push(statusBadge);
  const error = document.createElement("p");
  error.className = "sd-alert-banner";
  error.setAttribute("role", "status");
  error.hidden = !item.error;
  error.textContent = item.error ?? "";
  ui.errors.push(error);

  const runtimeActions = document.createElement("div");
  runtimeActions.className = "extension-actions";
  const enable = extensionButton("启用星核");
  const disable = extensionButton("停用星核");
  ui.enables.push(enable);
  ui.disables.push(disable);
  enable.addEventListener("click", () => { void extensionAction(item.id, "enable", {}, feedback); });
  disable.addEventListener("click", () => { void extensionAction(item.id, "disable", {}, feedback); });
  runtimeActions.append(enable, disable);
  runtimeSection.body.append(statusBadge.element, error, runtimeActions);
  stack.append(runtimeSection.section);

  if (item.fields.length) {
    const credentialSection = createPanelSection(
      "02 / CREDENTIALS",
      "平台接入凭据",
      `凭据独立存储于 env/${item.id}/.env，敏感密钥不会回传浏览器。`,
    );
    const form = document.createElement("form");
    form.className = "extension-form";
    for (const field of item.fields) {
      const wrapper = document.createElement("div");
      wrapper.className = "sd-field";
      const header = document.createElement("div");
      header.className = "sd-field-header";
      const fieldId = `ext-field-${item.id}-${field.key}`;
      const label = document.createElement("label");
      label.className = "sd-field-label";
      label.htmlFor = fieldId;
      label.textContent = field.label;
      const meta = document.createElement("span");
      meta.className = "sd-field-meta";
      meta.dataset.configured = String(field.configured);
      meta.textContent = `${field.required ? "必填" : "可选"} · ${field.configured ? "已配置" : "未配置"}`;
      header.append(label, meta);

      const input = document.createElement("input");
      input.id = fieldId;
      input.type = field.sensitive ? "password" : "text";
      input.autocomplete = field.sensitive ? "new-password" : "off";
      input.maxLength = 4096;
      if (!field.sensitive) input.value = field.value ?? "";
      else input.placeholder = "留空以保留已保存的密钥";
      wrapper.append(header, input);

      const entry: ExtensionFieldUI = { input, meta };
      if (field.sensitive) {
        const note = document.createElement("p");
        note.className = "sd-field-note";
        note.textContent = field.configured ? `${field.label} 已配置；留空不会覆盖现有密钥。` : `${field.label} 尚未配置。`;
        const clearLabel = document.createElement("label");
        clearLabel.className = "model-check";
        const clear = document.createElement("input");
        clear.type = "checkbox";
        clear.addEventListener("change", () => { input.disabled = clear.checked; });
        clearLabel.append(clear, document.createTextNode(`清除已保存的 ${field.label}`));
        wrapper.append(note, clearLabel);
        entry.note = note;
        entry.clear = clear;
      }
      form.append(wrapper);
      ui.fields.set(field.key, entry);
    }
    const saveActions = document.createElement("div");
    saveActions.className = "extension-actions";
    const save = document.createElement("button");
    save.type = "submit";
    save.className = "setup-primary";
    save.textContent = "保存凭据配置";
    saveActions.append(save);
    form.append(saveActions);
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      const values: Record<string, string | null> = {};
      for (const field of item.fields) {
        const entry = ui.fields.get(field.key)!;
        if (entry.clear?.checked) values[field.key] = null;
        else if (!field.sensitive || entry.input.value) values[field.key] = entry.input.value;
      }
      void extensionAction(item.id, "config", values, feedback).then((ok) => {
        if (ok) for (const field of item.fields) if (field.sensitive) {
          const entry = ui.fields.get(field.key)!;
          entry.input.value = "";
          entry.input.disabled = false;
          if (entry.clear) entry.clear.checked = false;
        }
      });
    });
    credentialSection.body.append(form);
    stack.append(credentialSection.section);
  }

  const lifecycleSection = createPanelSection(
    item.fields.length ? "03 / LIFECYCLE" : "02 / LIFECYCLE",
    "模块安装状态",
    item.builtin ? "内置星核随核心服务提供，不支持移除。" : "卸载将从已装载列表移除此星核；默认保留本地凭据文件。",
  );
  if (item.builtin) {
    const note = document.createElement("div");
    note.className = "sd-empty-bay";
    note.textContent = "核心内置星核，不可卸载。";
    lifecycleSection.body.append(note);
  } else {
    const deleteLabel = document.createElement("label");
    deleteLabel.className = "model-check";
    const deleteConfig = document.createElement("input");
    deleteConfig.type = "checkbox";
    deleteLabel.append(deleteConfig, document.createTextNode("卸载时同时删除本地凭据文件"));
    const deletePrivateData = document.createElement("input");
    deletePrivateData.type = "checkbox";
    const privateLabel = document.createElement("label");
    privateLabel.className = "model-check";
    privateLabel.append(deletePrivateData, document.createTextNode("卸载时同时删除星核私有缓存"));
    const dangerActions = document.createElement("div");
    dangerActions.className = "extension-actions";
    const uninstall = document.createElement("button");
    uninstall.type = "button";
    uninstall.className = "sd-btn-danger";
    uninstall.textContent = "卸载星核";
    uninstall.addEventListener("click", () => { void extensionAction(item.id, "uninstall", { deleteConfig: deleteConfig.checked, deletePrivateData: deletePrivateData.checked }, feedback); });
    dangerActions.append(uninstall);
    lifecycleSection.body.append(deleteLabel, privateLabel, dangerActions);
  }
  stack.append(lifecycleSection.section, feedback);
  return stack;
}

function toolUnavailableDetail(tool: ExtensionToolView): string {
  if (tool.available) return "可用";
  if (tool.trusted === false || tool.unavailableReason === "untrusted") return "未绑定可信实现";
  if (!tool.enabled) return "已独立停用";
  if (tool.unavailableReason === "pending_migration") return "所属星核待迁移";
  if (tool.unavailableReason === "extension_disabled") return "需先启用星核";
  if (tool.unavailableReason === "channel_disconnected") return "依赖渠道未连接";
  if (tool.unavailableReason === "runtime_uninstalled") return "底层运行时未安装";
  if (tool.unavailableReason === "starcore_error") return "星核运行异常";
  return "星核未就绪";
}

function promptsPage(item: ExtensionView, ui: ExtensionUI): HTMLElement {
  const container = document.createElement("div");
  container.className = "sd-module-list";
  const feedback = document.createElement("p");
  feedback.className = "starcore-feedback";
  feedback.setAttribute("role", "status");
  feedback.setAttribute("aria-live", "polite");
  if (item.promptWarnings?.length) {
    const warning = document.createElement("p");
    warning.className = "sd-alert-banner";
    warning.textContent = "Prompt 能力声明无效或 ID 重复，已阻止加载。";
    container.append(warning);
  }
  for (const prompt of item.prompts ?? []) {
    const row = document.createElement("article"); row.className = "extension-item";
    const head = document.createElement("div"); head.className = "sd-module-head";
    const titleGroup = document.createElement("div"); titleGroup.className = "sd-module-title-group";
    const heading = document.createElement("h2"); heading.textContent = prompt.name;
    titleGroup.append(heading);

    const resolvePromptSpec = (p: ExtensionPromptView): StatusSpec => {
      if (p.status === "incompatible") return { tone: "error", label: "契约不兼容", detail: "不能加载" };
      if (!p.trusted) return { tone: "unconfigured", label: "已声明", detail: "未绑定可信正文" };
      if (p.available) return { tone: "connected", label: "已启用", detail: "按范围注入" };
      if (p.enabled) return { tone: "pending", label: "已启用", detail: "等待星核运行" };
      return { tone: "disabled", label: "已停用" };
    };
    const status = createStatusBadge(resolvePromptSpec(prompt));
    const toggle = extensionButton(prompt.enabled ? "停用" : "启用");
    toggle.dataset.enabled = String(prompt.enabled);
    toggle.disabled = !item.installed || item.state === "pending_migration";
    toggle.addEventListener("click", () => {
      void extensionAction(item.id, "prompt", { id: prompt.id, enabled: toggle.dataset.enabled !== "true" }, feedback);
    });
    const controls = document.createElement("div"); controls.className = "sd-module-controls";
    controls.append(status.element, toggle);
    head.append(titleGroup, controls);

    const description = document.createElement("p");
    description.textContent = `${prompt.description} · ${prompt.id} · 生效范围：${prompt.scopes.join(" / ")} · 上限 ${prompt.maxBytes} B`;
    row.append(head, description);
    container.append(row);
    ui.prompts.set(prompt.id, { status, toggle });
  }
  container.append(feedback);
  return container;
}

function toolsPage(item: ExtensionView, ui: ExtensionUI): HTMLElement {
  const container = document.createElement("div");
  container.className = "sd-module-list";
  const feedback = document.createElement("p");
  feedback.className = "starcore-feedback";
  feedback.setAttribute("role", "status");
  feedback.setAttribute("aria-live", "polite");
  if (!item.tools.length) {
    const empty = document.createElement("div");
    empty.className = "sd-empty-bay";
    empty.textContent = "此星核当前未声明可调用的 Tool 模块。";
    container.append(empty);
  }
  for (const tool of item.tools) {
    const row = document.createElement("article"); row.className = "extension-item";
    const head = document.createElement("div"); head.className = "sd-module-head";
    const titleGroup = document.createElement("div"); titleGroup.className = "sd-module-title-group";
    const heading = document.createElement("h2"); heading.textContent = tool.name;
    const policy = tool.approvalPolicy === "automatic" ? "automatic" : "required";
    const policyTag = document.createElement("span");
    policyTag.className = "sd-tool-policy-tag";
    policyTag.dataset.policy = policy;
    policyTag.textContent = policy === "automatic" ? "自动执行" : "需人工审批";
    titleGroup.append(heading, policyTag);

    const controls = document.createElement("div"); controls.className = "sd-module-controls";
    const status = createStatusBadge({
      tone: tool.available ? "connected" : tool.trusted === false ? "unconfigured" : tool.enabled ? "pending" : "disabled",
      label: tool.enabled ? "已启用" : "已停用",
      detail: toolUnavailableDetail(tool),
    });
    const toggle = extensionButton(tool.enabled ? "停用" : "启用");
    toggle.dataset.enabled = String(tool.enabled);
    toggle.disabled = item.state === "pending_migration";
    toggle.addEventListener("click", () => { void extensionAction(item.id, "tool", { name: tool.name, enabled: toggle.dataset.enabled !== "true" }, feedback); });
    controls.append(status.element, toggle);
    head.append(titleGroup, controls);

    const description = document.createElement("p"); description.textContent = tool.id ? `${tool.description} · ${tool.id}` : tool.description;
    const schema = document.createElement("details"); schema.className = "sd-disclosure";
    const summary = document.createElement("summary"); summary.textContent = "参数 Schema";
    const pre = document.createElement("pre"); pre.className = "extension-schema"; pre.textContent = JSON.stringify(tool.parameters, null, 2);
    schema.append(summary, pre);
    row.append(head, description, schema);
    container.append(row);
    ui.tools.set(tool.name, { status, toggle });
  }
  container.append(feedback);
  return container;
}

function skillUnavailableDetail(skill: ExtensionSkillView): string {
  if (skill.available) return "可用于 Web 选择";
  if (skill.status === "incompatible" || skill.unavailableReason === "incompatible") return "不能加载";
  if (!skill.trusted || skill.unavailableReason === "untrusted") return "未绑定可信加载器";
  if (!skill.enabled || skill.unavailableReason === "disabled") return "已独立停用";
  if (skill.unavailableReason === "pending_migration") return "所属星核待迁移";
  if (skill.unavailableReason === "extension_disabled") return "需先启用星核";
  if (skill.unavailableReason === "dependency_unavailable") return "依赖能力未就绪";
  if (skill.unavailableReason === "channel_disconnected") return "依赖渠道未连接";
  if (skill.unavailableReason === "runtime_uninstalled") return "底层运行时未安装";
  if (skill.unavailableReason === "starcore_error") return "星核运行异常";
  return "星核未就绪";
}

function resolveSkillStatusSpec(skill: ExtensionSkillView): StatusSpec {
  if (skill.status === "incompatible" || skill.unavailableReason === "incompatible") {
    return { tone: "error", label: "契约不兼容", detail: "不能加载" };
  }
  if (!skill.trusted || skill.unavailableReason === "untrusted") {
    return { tone: "unconfigured", label: "已声明", detail: "未绑定可信加载器" };
  }
  if (skill.available) {
    return { tone: "connected", label: "已启用", detail: "可用于 Web 选择" };
  }
  if (skill.enabled) {
    return { tone: "pending", label: "已启用", detail: skillUnavailableDetail(skill) };
  }
  return { tone: "disabled", label: "已停用", detail: "已独立停用" };
}

function skillsPage(item: ExtensionView, ui: ExtensionUI): HTMLElement {
  const container = document.createElement("div");
  container.className = "sd-module-list";
  const feedback = document.createElement("p");
  feedback.className = "starcore-feedback";
  feedback.setAttribute("role", "status");
  feedback.setAttribute("aria-live", "polite");
  if (item.skillWarnings?.length) {
    const warning = document.createElement("p");
    warning.className = "sd-alert-banner";
    warning.textContent = "Skill 声明无效或 ID 重复，无法加载；请检查星核契约。";
    container.append(warning);
  }
  if (!item.skills.length) {
    const empty = document.createElement("div");
    empty.className = "sd-empty-bay";
    empty.textContent = item.id === "web-chat" ? "当前 Web 对话星核暂无可用 Skill 模块。" : "此星核当前未声明可加载的 Skill 模块。";
    container.append(empty);
  } else for (const skill of item.skills) {
    const row = document.createElement("article"); row.className = "extension-item";
    const head = document.createElement("div"); head.className = "sd-module-head";
    const titleGroup = document.createElement("div"); titleGroup.className = "sd-module-title-group";
    const title = document.createElement("h2"); title.textContent = skill.name;
    titleGroup.append(title);

    const status = createStatusBadge(resolveSkillStatusSpec(skill));
    const toggle = extensionButton(skill.enabled ? "停用" : "启用");
    toggle.dataset.enabled = String(skill.enabled);
    toggle.disabled = !item.installed || item.state === "pending_migration";
    const controls = document.createElement("div"); controls.className = "sd-module-controls";
    controls.append(status.element, toggle);
    head.append(titleGroup, controls);

    const depsNote = skill.requiredCapabilities?.length
      ? ` · 依赖：${skill.requiredCapabilities.join(", ")}`
      : skill.requiredAnyCapabilities?.length
        ? ` · 依赖（任一可用）：${skill.requiredAnyCapabilities.join(", ")}`
        : "";
    const description = document.createElement("p"); description.textContent = `${skill.description} · ${skill.id}${depsNote}`;
    toggle.addEventListener("click", () => {
      void extensionAction(item.id, "skill", { id: skill.id, enabled: toggle.dataset.enabled !== "true" }, feedback);
    });
    row.append(head, description);
    container.append(row);
    ui.skills.set(skill.id, { status, toggle });
  }
  container.append(feedback);
  return container;
}

type AgentSettings = {
  agentPrompt: string;
  webPrompt: string;
  webSkillFlowEnabled?: boolean;
  webSkillFlowOverridden?: boolean;
  tools: { name: string; description: string; enabled: boolean; approvalPolicy?: "required" | "automatic" }[];
};
async function agentSettings(body?: unknown): Promise<AgentSettings> {
  const response = await fetch("/api/v1/agent/settings", body === undefined ? { cache: "no-store" } : { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  if (!response.ok) throw new Error("设置未保存，请检查连接或输入。");
  return await response.json() as AgentSettings;
}
function promptSettings(key: "agentPrompt" | "webPrompt"): HTMLElement {
  const form = document.createElement("form"); form.className = "extension-form";
  const label = document.createElement("label"); label.textContent = key === "agentPrompt" ? "星尘主体提示词" : "Web 渠道提示词";
  const input = document.createElement("textarea"); input.rows = 8; input.maxLength = 4000; label.append(input);
  const feedback = document.createElement("p"); feedback.className = "starcore-feedback"; feedback.setAttribute("role", "status");
  const actions = document.createElement("div"); actions.className = "extension-actions";
  const save = document.createElement("button"); save.type = "submit"; save.className = "setup-primary"; save.textContent = "保存提示词";
  const reset = extensionButton("恢复默认");
  actions.append(save, reset);
  const load = async () => { try { input.value = (await agentSettings())[key]; } catch { feedback.textContent = "无法读取提示词。"; } };
  form.addEventListener("submit", (event) => { event.preventDefault(); void agentSettings({ [key]: input.value }).then(() => { feedback.textContent = "已保存。"; }).catch(() => { feedback.textContent = "保存失败。"; }); });
  reset.addEventListener("click", () => { void agentSettings({ [key]: null }).then(async () => { await load(); feedback.textContent = "已恢复默认。"; }).catch(() => { feedback.textContent = "恢复失败。"; }); });
  form.append(label, actions, feedback); queueMicrotask(() => { void load(); });
  window.addEventListener("stardust-conversations-ready", () => { void load(); });
  return form;
}
function webSkillFlowSettings(): HTMLElement {
  const row = document.createElement("article");
  row.className = "extension-item";
  const head = document.createElement("div");
  head.className = "sd-module-head";
  const titleGroup = document.createElement("div");
  titleGroup.className = "sd-module-title-group";
  const label = document.createElement("strong");
  label.textContent = "Web Skill 按需加载流程";
  titleGroup.append(label);
  const status = createStatusBadge({ tone: "connected", label: "已启用", detail: "按任务与权限选择" });
  const toggle = extensionButton("停用");
  const controls = document.createElement("div");
  controls.className = "sd-module-controls";
  controls.append(status.element, toggle);
  head.append(titleGroup, controls);
  const desc = document.createElement("p");
  desc.textContent = "控制 Web 对话是否按关键词或 @skill-id 动态加载已安装、已启用且满足能力依赖的可信星核 Skill。不会开启未授权星核或绕过 Tool 审批。";
  const feedback = document.createElement("p");
  feedback.className = "starcore-feedback";
  feedback.setAttribute("role", "status");
  let currentEnabled = true;
  const load = async () => {
    try {
      const s = await agentSettings();
      currentEnabled = s.webSkillFlowEnabled !== false;
      const overridden = Boolean(s.webSkillFlowOverridden);
      status.update({
        tone: currentEnabled ? "connected" : "disabled",
        label: currentEnabled ? "已启用" : "已停用",
        detail: overridden ? "由环境变量覆盖" : currentEnabled ? "按任务与权限选择" : "全局关闭",
      });
      toggle.textContent = currentEnabled ? "停用" : "启用";
      toggle.disabled = overridden;
    } catch {
      feedback.textContent = "无法读取 Web Skill 流程设置。";
    }
  };
  toggle.addEventListener("click", () => {
    toggle.disabled = true;
    feedback.textContent = "";
    void agentSettings({ webSkillFlowEnabled: !currentEnabled })
      .then(async () => {
        await load();
        feedback.textContent = "已保存。";
      })
      .catch(() => {
        feedback.textContent = "保存失败。";
        toggle.disabled = false;
      });
  });
  row.append(head, desc, feedback);
  queueMicrotask(() => { void load(); });
  window.addEventListener("stardust-conversations-ready", () => { void load(); });
  return row;
}
getElement<HTMLElement>("agent-prompt-settings").append(promptSettings("agentPrompt"), webSkillFlowSettings());
function webToolsPage(): HTMLElement {
  const container = document.createElement("div"); container.className = "sd-module-list";
  const list = document.createElement("div"); list.className = "sd-module-list";
  const feedback = document.createElement("p"); feedback.className = "starcore-feedback"; feedback.setAttribute("role", "status");
  const load = async () => {
    try {
      const settings = await agentSettings(); list.replaceChildren();
      for (const tool of settings.tools) {
        const row = document.createElement("article"); row.className = "extension-item";
        const head = document.createElement("div"); head.className = "sd-module-head";
        const titleGroup = document.createElement("div"); titleGroup.className = "sd-module-title-group";
        const label = document.createElement("strong"); label.textContent = tool.name === "search_history" ? "跨会话记忆 Tool (search_history)" : tool.name;
        const policy = tool.approvalPolicy === "automatic" ? "automatic" : "required";
        const policyTag = document.createElement("span");
        policyTag.className = "sd-tool-policy-tag";
        policyTag.dataset.policy = policy;
        policyTag.textContent = policy === "automatic" ? "自动执行" : "需人工审批";
        titleGroup.append(label, policyTag);
        const status = createStatusBadge({ tone: tool.enabled ? "connected" : "disabled", label: tool.enabled ? "已启用" : "已停用" });
        const toggle = extensionButton(tool.enabled ? "停用" : "启用");
        toggle.setAttribute("aria-label", `${tool.enabled ? "停用" : "启用"} ${label.textContent}`);
        toggle.addEventListener("click", () => { toggle.disabled = true; void agentSettings({ tool: { name: tool.name, enabled: !tool.enabled } }).then(load).catch(() => { feedback.textContent = "保存失败。"; toggle.disabled = false; }); });
        const controls = document.createElement("div"); controls.className = "sd-module-controls";
        controls.append(status.element, toggle);
        head.append(titleGroup, controls);
        const description = document.createElement("p"); description.textContent = tool.description;
        row.append(head, description); list.append(row);
      }
    } catch { feedback.textContent = "无法读取 Tool 状态。"; }
  };
  container.append(list, feedback); queueMicrotask(() => { void load(); });
  window.addEventListener("stardust-channel-tools-changed", () => { void load(); });
  return container;
}
type StarcoreTriggerPolicy = { type: "ratio" | "count"; value: number };
type StarcoreContextSettingView = {
  channelId: string;
  starcoreId: string;
  name: string;
  defaultCapacity: number;
  defaultTrigger: StarcoreTriggerPolicy;
  defaultOrganizeThreshold: number;
  effectivePolicy: {
    capacity: number;
    trigger: StarcoreTriggerPolicy;
    triggerCount: number;
    organizeThreshold: number;
    autoOrganize: boolean;
    sources: { capacity: string; trigger: string; organizeThreshold: string };
  };
  starcoreDefaults: {
    capacity: number;
    trigger: StarcoreTriggerPolicy;
    organizeThreshold: number;
  };
  capacityOverride: number | null;
  triggerOverride: StarcoreTriggerPolicy | null;
  organizeThresholdOverride: number | null;
  autoOrganizeOverride: boolean | null;
};
type StarcoreScopeView = {
  id: string;
  mode: string;
  kind: string;
  title: string;
  channelId: string;
  starcoreId: string;
  shortCount: number;
  capacity: number;
  trigger: StarcoreTriggerPolicy;
  triggerRatio: number;
  triggerCount: number;
  longBytes: number;
  entryCount: number;
  organizeThreshold: number;
  autoOrganize: boolean;
  longTermPaused?: boolean;
  stateReason?: string | null;
  sources: { capacity: string; trigger: string; organizeThreshold: string };
  inherited: {
    capacity: number;
    trigger: StarcoreTriggerPolicy;
    triggerCount: number;
    organizeThreshold: number;
    autoOrganize: boolean;
  };
  overrides: {
    capacity: number | null;
    trigger: StarcoreTriggerPolicy | null;
    organizeThreshold: number | null;
    autoOrganize: boolean | null;
  };
};
type StarcoreContextOverview = {
  starcoreSettings?: StarcoreContextSettingView[];
  channelSettings?: StarcoreContextSettingView[];
  scopes: StarcoreScopeView[];
};

const policySourceText: Record<string, string> = {
  scope_user: "域自定义覆盖",
  starcore_user: "星核级覆盖",
  global_user: "全局用户设置",
  scope_declared: "星核声明域默认",
  starcore_declared: "星核默认策略",
  core: "Core 回退默认",
};

function formatStarcoreTrigger(trigger: StarcoreTriggerPolicy, triggerCount?: number): string {
  const base = trigger.type === "count" ? `固定 ${trigger.value} 条` : `比例 ${trigger.value}%`;
  return triggerCount !== undefined ? `${base}（第 ${triggerCount} 条触发）` : base;
}

async function contextPolicyApi<T>(url: string, method = "GET", body?: unknown): Promise<T> {
  const response = await fetch(url, {
    method,
    cache: "no-store",
    ...(body === undefined ? {} : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
  });
  const payload = (await response.json()) as T & { error?: string; message?: string };
  if (!response.ok) {
    throw new Error(payload.message || payload.error || "设置保存失败，请检查输入参数。");
  }
  return payload;
}

function contextScopesPage(item: ExtensionView): HTMLElement {
  const stack = document.createElement("div");
  stack.className = "sd-panel-stack";
  stack.dataset.starcoreContextPage = item.id;

  const defaultSection = createPanelSection(
    "01 / DEFAULT POLICY",
    `${item.name} 默认上下文策略`,
    "配置此星核所有上下文域默认继承的短期容量、综合触发方式与长期容量实验阈值；与全局上下文设置共用同一 Core 策略引擎。",
    true,
  );
  const policySummary = document.createElement("p");
  policySummary.className = "sd-scope-card-summary";
  policySummary.textContent = "正在读取默认上下文策略…";

  const defaultForm = document.createElement("form");
  defaultForm.className = "extension-form context-scope-form";
  defaultForm.dataset.role = "starcore-default-policy-form";

  const defaultGrid = document.createElement("div");
  defaultGrid.className = "sd-scope-form-grid";

  const makeField = (labelText: string, control: HTMLElement, id: string): HTMLElement => {
    const wrap = document.createElement("div");
    wrap.className = "context-field";
    const lbl = document.createElement("label");
    lbl.htmlFor = id;
    lbl.textContent = labelText;
    control.id = id;
    wrap.append(lbl, control);
    return wrap;
  };

  const defCapInput = document.createElement("input");
  defCapInput.type = "number";
  defCapInput.min = "1";
  defCapInput.max = "200";
  defCapInput.dataset.starcoreField = "capacity";

  const defTrigMode = document.createElement("select");
  defTrigMode.dataset.starcoreField = "triggerMode";

  const defTrigVal = document.createElement("input");
  defTrigVal.type = "number";
  defTrigVal.min = "1";
  defTrigVal.max = "100";
  defTrigVal.step = "1";
  defTrigVal.dataset.starcoreField = "triggerValue";

  const defThreshInput = document.createElement("input");
  defThreshInput.type = "number";
  defThreshInput.min = "1";
  defThreshInput.max = "10000000";
  defThreshInput.dataset.starcoreField = "organizeThreshold";

  defTrigMode.addEventListener("change", () => {
    defTrigVal.max = defTrigMode.value === "count" ? "200" : "100";
    if (defTrigMode.value === "inherit") defTrigVal.value = "";
  });

  defaultGrid.append(
    makeField("短期容量覆盖（1–200 条）", defCapInput, `sc-def-cap-${item.id}`),
    makeField("综合触发方式", defTrigMode, `sc-def-trig-mode-${item.id}`),
    makeField("综合触发值", defTrigVal, `sc-def-trig-val-${item.id}`),
    makeField("长期容量实验阈值（字节）", defThreshInput, `sc-def-thresh-${item.id}`),
  );

  const defaultActions = document.createElement("div");
  defaultActions.className = "extension-actions";
  const saveDefaultBtn = document.createElement("button");
  saveDefaultBtn.type = "submit";
  saveDefaultBtn.className = "setup-primary";
  saveDefaultBtn.textContent = "保存默认策略";
  const resetDefaultBtn = extensionButton("恢复继承的默认策略");
  const reloadBtn = extensionButton("刷新域列表");
  defaultActions.append(saveDefaultBtn, resetDefaultBtn, reloadBtn);

  const defaultFeedback = document.createElement("p");
  defaultFeedback.className = "starcore-feedback";
  defaultFeedback.setAttribute("role", "status");

  defaultForm.append(defaultGrid, defaultActions, defaultFeedback);
  defaultSection.body.append(policySummary, defaultForm);

  const scopesSection = createPanelSection(
    "02 / CONTEXT SCOPES",
    "已创建的上下文域",
    item.id === "qq-bot"
      ? "每个 QQ 群聊按 Bot 实例与群稳定标识拥有独立上下文域，私聊共用默认域；群改名不改变域身份，各域可单独覆盖策略或恢复默认。"
      : "查看并调整此星核下已创建的上下文域策略。",
    true,
  );
  const scopesList = document.createElement("div");
  scopesList.className = "sd-scope-settings-list";
  scopesSection.body.append(scopesList);

  stack.append(defaultSection.section, scopesSection.section);

  const notifyGlobal = () => {
    window.dispatchEvent(new CustomEvent("stardust-context-updated"));
  };

  const renderScopeCard = (scope: StarcoreScopeView): HTMLElement => {
    const card = document.createElement("article");
    card.className = "sd-scope-card";
    card.dataset.scopeId = scope.id;

    const head = document.createElement("div");
    head.className = "sd-scope-card-head";
    const titleGroup = document.createElement("div");
    titleGroup.className = "sd-scope-card-title";
    const h3 = document.createElement("h3");
    h3.textContent = scope.title;
    const hasOverride =
      scope.overrides.capacity !== null ||
      scope.overrides.trigger !== null ||
      scope.overrides.organizeThreshold !== null ||
      scope.overrides.autoOrganize !== null;
    const srcSpan = document.createElement("span");
    srcSpan.className = "sd-scope-card-source";
    srcSpan.textContent = hasOverride
      ? "当前使用域级自定义覆盖"
      : `继承策略（${policySourceText[scope.sources.capacity] ?? "默认"}）`;
    titleGroup.append(h3, srcSpan);

    const statusSpec: StatusSpec =
      scope.stateReason === "FAILED"
        ? { tone: "error", label: "综合异常", detail: scope.longTermPaused ? "已暂停该域长期读取" : undefined }
        : scope.stateReason === "SYNTHESIZING"
          ? { tone: "pending", label: "正在综合" }
          : scope.stateReason === "ORGANIZING"
            ? { tone: "pending", label: "正在整理" }
            : scope.stateReason === "QUEUED"
              ? { tone: "pending", label: "排队等待" }
              : { tone: "connected", label: "正常" };
    const badge = createStatusBadge(statusSpec);
    head.append(titleGroup, badge.element);

    const summary = document.createElement("p");
    summary.className = "sd-scope-card-summary";
    summary.textContent = `短期占用 ${scope.shortCount} / ${scope.capacity} 条 · 触发 ${formatStarcoreTrigger(scope.trigger, scope.triggerCount)} · 长期内容 ${scope.longBytes.toLocaleString()} B / 阈值 ${scope.organizeThreshold.toLocaleString()} B`;

    const bar = document.createElement("div");
    bar.className = "context-scope-bar";
    bar.setAttribute("aria-hidden", "true");
    const max = Math.max(scope.shortCount, scope.capacity, 1);
    const fill = document.createElement("span");
    fill.className = "context-geo-fill";
    fill.style.width = `${scope.shortCount > 0 ? (Math.min(scope.shortCount, scope.capacity) / max) * 100 : 0}%`;
    if (scope.shortCount === 0) fill.style.opacity = "0";
    const trig = document.createElement("span");
    trig.className = "context-geo-trigger";
    trig.style.left = `${Math.min(100, (Math.min(scope.triggerCount, max) / max) * 100)}%`;
    bar.append(fill, trig);

    const form = document.createElement("form");
    form.className = "extension-form context-scope-form";
    const grid = document.createElement("div");
    grid.className = "sd-scope-form-grid";

    const capInput = document.createElement("input");
    capInput.type = "number";
    capInput.min = "1";
    capInput.max = "200";
    capInput.name = "capacity";
    capInput.placeholder = `继承 ${scope.inherited.capacity} 条`;
    capInput.value = scope.overrides.capacity === null ? "" : String(scope.overrides.capacity);

    const trigMode = document.createElement("select");
    trigMode.name = "triggerMode";
    const inhTrigDesc = scope.inherited.trigger.type === "count" ? `${scope.inherited.trigger.value} 条` : `${scope.inherited.trigger.value}%`;
    trigMode.append(
      new Option(`继承默认（${inhTrigDesc}）`, "inherit"),
      new Option("百分比模式（ratio）", "ratio"),
      new Option("固定条目模式（count）", "count"),
    );
    trigMode.value = scope.overrides.trigger ? scope.overrides.trigger.type : "inherit";

    const trigVal = document.createElement("input");
    trigVal.type = "number";
    trigVal.min = "1";
    trigVal.max = trigMode.value === "count" ? "200" : "100";
    trigVal.step = "1";
    trigVal.name = "triggerValue";
    trigVal.placeholder = `继承 ${inhTrigDesc}`;
    trigVal.value = scope.overrides.trigger ? String(scope.overrides.trigger.value) : "";

    trigMode.addEventListener("change", () => {
      trigVal.max = trigMode.value === "count" ? "200" : "100";
      if (trigMode.value === "inherit") trigVal.value = "";
    });

    const threshInput = document.createElement("input");
    threshInput.type = "number";
    threshInput.min = "1";
    threshInput.max = "10000000";
    threshInput.name = "organizeThreshold";
    threshInput.placeholder = `继承 ${scope.inherited.organizeThreshold} B`;
    threshInput.value = scope.overrides.organizeThreshold === null ? "" : String(scope.overrides.organizeThreshold);

    grid.append(
      makeField("短期容量（条）", capInput, `scope-cap-${scope.id}`),
      makeField("综合触发方式", trigMode, `scope-trig-mode-${scope.id}`),
      makeField("综合触发值", trigVal, `scope-trig-val-${scope.id}`),
      makeField("长期容量阈值（字节）", threshInput, `scope-thresh-${scope.id}`),
    );

    const actions = document.createElement("div");
    actions.className = "extension-actions";
    const saveBtn = document.createElement("button");
    saveBtn.type = "submit";
    saveBtn.className = "setup-primary";
    saveBtn.textContent = "保存此域设置";
    const resetBtn = extensionButton("恢复继承的默认策略");
    actions.append(saveBtn, resetBtn);

    const feedback = document.createElement("p");
    feedback.className = "starcore-feedback";
    feedback.setAttribute("role", "status");

    form.addEventListener("submit", (ev) => {
      ev.preventDefault();
      const rawCap = capInput.value.trim();
      const rawTrig = trigVal.value.trim();
      const rawThresh = threshInput.value.trim();
      let triggerPayload: StarcoreTriggerPolicy | null;
      if (trigMode.value === "inherit" && !rawTrig) {
        triggerPayload = null;
      } else if (!rawTrig) {
        feedback.textContent = "选择自定义触发方式时请填写触发值，或切换为“继承默认”。";
        return;
      } else {
        const effectiveType: "ratio" | "count" = trigMode.value === "count" ? "count" : "ratio";
        triggerPayload = { type: effectiveType, value: Number(rawTrig) };
      }

      saveBtn.disabled = true;
      void contextPolicyApi(`/api/v1/context/scopes/${encodeURIComponent(scope.id)}/settings`, "PUT", {
        capacity: rawCap ? Number(rawCap) : null,
        trigger: triggerPayload,
        organizeThreshold: rawThresh ? Number(rawThresh) : null,
      })
        .then(async () => {
          await load();
          notifyGlobal();
        })
        .catch((err: unknown) => {
          feedback.textContent = err instanceof Error ? err.message : "保存失败。";
        })
        .finally(() => {
          saveBtn.disabled = false;
        });
    });

    resetBtn.addEventListener("click", () => {
      resetBtn.disabled = true;
      void contextPolicyApi(`/api/v1/context/scopes/${encodeURIComponent(scope.id)}/settings`, "PUT", {
        capacity: null,
        trigger: null,
        organizeThreshold: null,
        autoOrganize: null,
      })
        .then(async () => {
          await load();
          notifyGlobal();
        })
        .catch((err: unknown) => {
          feedback.textContent = err instanceof Error ? err.message : "恢复默认策略失败。";
        })
        .finally(() => {
          resetBtn.disabled = false;
        });
    });

    form.append(grid, actions, feedback);
    card.append(head, summary, bar, form);
    return card;
  };

  const load = async () => {
    try {
      const overview = await contextPolicyApi<StarcoreContextOverview>("/api/v1/context");
      const list = overview.starcoreSettings ?? overview.channelSettings ?? [];
      const scSetting = list.find((s) => s.starcoreId === item.id || s.channelId === item.id);
      if (scSetting) {
        const eff = scSetting.effectivePolicy;
        const srcText = policySourceText[eff.sources.capacity] ?? "默认";
        policySummary.textContent = `当前默认策略：短期容量 ${eff.capacity} 条 · 触发 ${formatStarcoreTrigger(eff.trigger, eff.triggerCount)} · 长期实验阈值 ${eff.organizeThreshold.toLocaleString()} B（来源：${srcText}）`;
        defCapInput.placeholder = `继承 ${scSetting.defaultCapacity} 条（留空继承）`;
        defCapInput.value = scSetting.capacityOverride === null ? "" : String(scSetting.capacityOverride);

        const inhTrig = scSetting.defaultTrigger ?? { type: "ratio", value: 80 };
        const inhTrigLabel = inhTrig.type === "count" ? `${inhTrig.value} 条` : `${inhTrig.value}%`;
        defTrigMode.replaceChildren(
          new Option(`继承默认（${inhTrigLabel}）`, "inherit"),
          new Option("百分比模式（ratio）", "ratio"),
          new Option("固定条目模式（count）", "count"),
        );
        defTrigMode.value = scSetting.triggerOverride ? scSetting.triggerOverride.type : "inherit";
        defTrigVal.max = defTrigMode.value === "count" ? "200" : "100";
        defTrigVal.placeholder = `继承 ${inhTrigLabel}（留空继承）`;
        defTrigVal.value = scSetting.triggerOverride ? String(scSetting.triggerOverride.value) : "";

        defThreshInput.placeholder = `继承 ${scSetting.defaultOrganizeThreshold} B（留空继承）`;
        defThreshInput.value = scSetting.organizeThresholdOverride === null ? "" : String(scSetting.organizeThresholdOverride);
      }

      const memberScopes = overview.scopes
        .filter((s) => s.starcoreId === item.id || s.channelId === item.id)
        .sort((a, b) => (a.mode === "channel" ? 0 : 1) - (b.mode === "channel" ? 0 : 1) || a.title.localeCompare(b.title));
      scopesList.replaceChildren();
      if (!memberScopes.length) {
        const empty = document.createElement("div");
        empty.className = "sd-empty-bay";
        empty.textContent =
          item.id === "qq-bot"
            ? "尚未创建群聊或私聊上下文域；首次收到可信群聊消息时将自动创建独立群聊域并继承上方默认策略。"
            : "当前尚未创建任何上下文域。";
        scopesList.append(empty);
      } else {
        for (const scope of memberScopes) {
          scopesList.append(renderScopeCard(scope));
        }
      }
    } catch {
      defaultFeedback.textContent = "无法读取上下文域配置，请检查服务连接。";
    }
  };

  defaultForm.addEventListener("submit", (ev) => {
    ev.preventDefault();
    const rawCap = defCapInput.value.trim();
    const rawTrig = defTrigVal.value.trim();
    const rawThresh = defThreshInput.value.trim();
    let triggerPayload: StarcoreTriggerPolicy | null;
    if (defTrigMode.value === "inherit" && !rawTrig) {
      triggerPayload = null;
    } else if (!rawTrig) {
      defaultFeedback.textContent = "选择自定义触发方式时请填写触发值，或切换为“继承默认”。";
      return;
    } else {
      const effectiveType: "ratio" | "count" = defTrigMode.value === "count" ? "count" : "ratio";
      triggerPayload = { type: effectiveType, value: Number(rawTrig) };
    }

    saveDefaultBtn.disabled = true;
    defaultFeedback.textContent = "";
    void contextPolicyApi(`/api/v1/context/starcores/${encodeURIComponent(item.id)}/settings`, "PUT", {
      capacity: rawCap ? Number(rawCap) : null,
      trigger: triggerPayload,
      organizeThreshold: rawThresh ? Number(rawThresh) : null,
    })
      .then(async () => {
        await load();
        defaultFeedback.textContent = "已保存默认上下文策略。";
        notifyGlobal();
      })
      .catch((err: unknown) => {
        defaultFeedback.textContent = err instanceof Error ? err.message : "保存失败。";
      })
      .finally(() => {
        saveDefaultBtn.disabled = false;
      });
  });

  resetDefaultBtn.addEventListener("click", () => {
    resetDefaultBtn.disabled = true;
    defaultFeedback.textContent = "";
    void contextPolicyApi(`/api/v1/context/starcores/${encodeURIComponent(item.id)}/settings`, "PUT", {
      capacity: null,
      trigger: null,
      organizeThreshold: null,
      autoOrganize: null,
    })
      .then(async () => {
        await load();
        defaultFeedback.textContent = "已恢复继承的默认策略。";
        notifyGlobal();
      })
      .catch((err: unknown) => {
        defaultFeedback.textContent = err instanceof Error ? err.message : "恢复默认策略失败。";
      })
      .finally(() => {
        resetDefaultBtn.disabled = false;
      });
  });

  reloadBtn.addEventListener("click", () => {
    defaultFeedback.textContent = "";
    void load();
  });

  const targetHash = `#${extensionPath(item.id)}/context-scopes`;
  window.addEventListener("hashchange", () => {
    if (location.hash === targetHash) void load();
  });
  window.addEventListener("stardust-context-updated", () => {
    void load();
  });
  queueMicrotask(() => {
    void load();
  });
  return stack;
}

const extensionPageFactories: Record<string, (item: ExtensionView, ui: ExtensionUI) => HTMLElement> = {
  config: configPage,
  "context-scopes": (item) => contextScopesPage(item),
  storage: (item) => createStarcoreStoragePermissionsPanel(item.id, item.name),
  "qq-capabilities": (item) => buildQQCapabilityTests(item.id),
  tools: toolsPage,
  skills: skillsPage,
  prompts: promptsPage,
  "web-prompt": () => promptSettings("webPrompt"),
  "web-tools": () => webToolsPage(),
};

function subsystemCategoryLabel(pageKind: string): string {
  const map: Record<string, string> = {
    config: "RUNTIME & CONFIG",
    "context-scopes": "CONTEXT SCOPES",
    storage: "STORAGE & SANDBOX",
    "qq-capabilities": "PROTOCOL DIAGNOSTICS",
    tools: "TOOL CAPABILITIES",
    skills: "SKILL CAPABILITIES",
    prompts: "PROMPT CAPABILITIES",
    "web-prompt": "CHANNEL PROMPT",
    "web-tools": "CHANNEL TOOLS",
  };
  return map[pageKind] ?? "SUBSYSTEM";
}

function subsystemLiveSummary(item: ExtensionView, pageKind: string): string {
  if (pageKind === "config") {
    if (item.state === "pending_migration") return "待迁移 · 已隔离";
    if (!item.fields.length) return item.enabled ? "已启用" : "已停用";
    const configured = item.fields.filter((f) => f.configured).length;
    return `参数 ${configured}/${item.fields.length} 已配置`;
  }
  if (pageKind === "context-scopes") {
    return item.id === "qq-bot" ? "群聊独立域 · 策略继承" : "上下文域策略";
  }
  if (pageKind === "storage") return "目录权限 · 挂载计划";
  if (pageKind === "qq-capabilities") return item.channel?.available ? "渠道在线 · 12 项测试" : "需连接渠道 · 12 项测试";
  if (pageKind === "tools") {
    const availCount = item.tools.filter((t) => t.available).length;
    const enabledCount = item.tools.filter((t) => t.enabled).length;
    return `${availCount} 可用 · ${enabledCount}/${item.tools.length} 已启用`;
  }
  if (pageKind === "skills") {
    const availCount = item.skills.filter((s) => s.available).length;
    return `${availCount}/${item.skills.length} 项可用`;
  }
  if (pageKind === "prompts") {
    const list = item.prompts ?? [];
    const availCount = list.filter((p) => p.available).length;
    return `${availCount}/${list.length} 项可用`;
  }
  return "实时生效";
}

function shouldShowManagementPage(item: ExtensionView, page: ExtensionPageView): boolean {
  if (page.pageKind === "tools") return item.tools.length > 0;
  if (page.pageKind === "skills") return item.skills.length > 0 || Boolean(item.skillWarnings?.length);
  if (page.pageKind === "prompts") return Boolean(item.prompts?.length) || Boolean(item.promptWarnings?.length);
  if (page.pageKind === "storage") return Boolean(item.storageDeclared ?? item.channel);
  if (page.pageKind === "web-prompt" || page.pageKind === "qq-capabilities" || page.pageKind === "context-scopes") {
    return Boolean(item.channel);
  }
  return true;
}

function registerExtensionPages(item: ExtensionView): void {
  const ui: ExtensionUI = { sections: [], statuses: [], errors: [], fields: new Map(), enables: [], disables: [], tools: new Map(), skills: new Map(), prompts: new Map(), syncCallbacks: [] };
  extensionPages.set(item.id, ui);
  const rootPath = extensionPath(item.id);
  dynamicDescriptions.set(rootPath, item.description);
  dynamicEyebrows.set(rootPath, `${starcoreCompositionLabel(item)} · ${item.id} · v${item.version}`);

  const register = (path: string, title: string, content: HTMLElement): void => {
    const section = document.createElement("section"); section.className = "nav-page content-section extension-detail"; section.dataset.page = path; section.hidden = true; section.inert = true;
    section.append(content); pageStage.append(section); navPages.push(section); ui.sections.push(section);
    extensionRoutes.set(path, { page: { label: title, path }, section, owner: item.id, parentPath: path === rootPath ? "/extensions/installed" : rootPath });
  };

  const root = document.createElement("div");
  root.className = "extension-detail-frame extension-overview-frame";

  const ledger = document.createElement("dl");
  ledger.className = "sd-spec-ledger";
  const makeSpecCell = (term: string, valueNode: HTMLElement | string, mono = false): HTMLElement => {
    const cell = document.createElement("div"); cell.className = "sd-spec-cell";
    const dt = document.createElement("dt"); dt.textContent = term;
    const dd = document.createElement("dd");
    if (mono) dd.classList.add("sd-spec-mono");
    if (typeof valueNode === "string") dd.textContent = valueNode;
    else dd.append(valueNode);
    cell.append(dt, dd);
    ledger.append(cell);
    return dd;
  };
  const overviewStatus = createStatusBadge(resolveExtensionStatus(item));
  ui.statuses.push(overviewStatus);
  makeSpecCell("运行状态", overviewStatus.element);
  makeSpecCell("星核标识与版本", `${item.id} · v${item.version}`, true);
  const credentialDd = makeSpecCell("配置与安装", "—");
  const capabilityDd = makeSpecCell("声明能力组合", "—");

  const errorBanner = document.createElement("p");
  errorBanner.className = "sd-alert-banner";
  errorBanner.setAttribute("role", "status");
  errorBanner.hidden = !item.error;
  errorBanner.textContent = item.error ?? "";
  ui.errors.push(errorBanner);

  const quickBar = document.createElement("div");
  quickBar.className = "starcore-quick-bar";
  const quickCopy = document.createElement("div");
  quickCopy.className = "starcore-quick-copy";
  const quickSummary = document.createElement("span");
  quickCopy.append(quickSummary);
  const quickActions = document.createElement("div");
  quickActions.className = "starcore-quick-actions";
  const quickFeedback = document.createElement("p");
  quickFeedback.className = "starcore-feedback";
  quickFeedback.setAttribute("role", "status");
  const quickEnable = extensionButton("启用星核");
  const quickDisable = extensionButton("停用星核");
  ui.enables.push(quickEnable);
  ui.disables.push(quickDisable);
  quickEnable.addEventListener("click", () => { void extensionAction(item.id, "enable", {}, quickFeedback); });
  quickDisable.addEventListener("click", () => { void extensionAction(item.id, "disable", {}, quickFeedback); });
  const configSubpage = item.managementPages.find((p) => p.pageKind === "config");
  const quickConfigLink = configSubpage && item.fields.length ? extensionLink("配置参数 →", `${rootPath}/${configSubpage.pageId}`, "setup-secondary") : undefined;
  if (quickConfigLink) quickActions.append(quickConfigLink);
  quickActions.append(quickEnable, quickDisable);
  quickBar.append(quickCopy, quickActions);

  const subsystemSection = document.createElement("section");
  subsystemSection.className = "sd-subsystem-section";
  const subsystemHeader = document.createElement("div");
  subsystemHeader.className = "starcore-group-header";
  const subsystemTitleWrap = document.createElement("div");
  subsystemTitleWrap.className = "starcore-group-title";
  const square = document.createElement("i"); square.className = "label-square"; square.setAttribute("aria-hidden", "true");
  const subsystemH2 = document.createElement("h2"); subsystemH2.textContent = "子系统控制面板";
  subsystemTitleWrap.append(square, subsystemH2);
  const subsystemMeta = document.createElement("span"); subsystemMeta.className = "starcore-group-meta"; subsystemMeta.textContent = "SUBSYSTEM PANELS · 选择模块展开下级工作面";
  subsystemHeader.append(subsystemTitleWrap, subsystemMeta);

  const basePages = item.managementPages.some((p) => p.pageKind === "prompts") || !(item.prompts?.length || item.promptWarnings?.length)
    ? item.managementPages
    : [
        ...item.managementPages,
        {
          pageId: "prompts",
          pageKind: "prompts",
          title: "Prompt 管理",
          description: "独立启停此星核提供的补充行为指引。",
        },
      ];
  const withStoragePages = basePages.some((p) => p.pageKind === "storage")
    ? basePages
    : [
        ...basePages,
        {
          pageId: "storage",
          pageKind: "storage",
          title: "存储与沙盒授权",
          description: "管理此星核的资源目录读写权限与未来沙盒 /mnt 只读挂载计划。",
        },
      ];
  const effectiveManagementPages = withStoragePages.filter((page) => shouldShowManagementPage(item, page));

  const links = document.createElement("div");
  links.className = "extension-page-links";
  const subpageStatusSpans: { pageKind: string; node: HTMLElement }[] = [];
  for (const page of effectiveManagementPages) {
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(page.pageId) || !Object.hasOwn(extensionPageFactories, page.pageKind)) continue;
    const subPath = `${rootPath}/${page.pageId}`;
    dynamicDescriptions.set(subPath, page.description);
    dynamicEyebrows.set(subPath, `${item.name} · v${item.version} · 子系统面板`);

    const link = extensionLink("", subPath, "extension-page-link");
    const top = document.createElement("span"); top.className = "extension-page-top";
    const kindSpan = document.createElement("span"); kindSpan.textContent = subsystemCategoryLabel(page.pageKind);
    const liveSpan = document.createElement("span"); liveSpan.textContent = subsystemLiveSummary(item, page.pageKind);
    subpageStatusSpans.push({ pageKind: page.pageKind, node: liveSpan });
    top.append(kindSpan, liveSpan);

    const body = document.createElement("span"); body.className = "extension-page-body";
    const icon = document.createElement("span"); icon.className = "extension-icon-box"; icon.append(extensionIcon(page.pageKind));
    const copy = document.createElement("span"); copy.className = "extension-page-copy";
    // Keep <strong> as the first heading-like element inside the link for shared-title FLIP transition.
    const title = document.createElement("strong"); title.textContent = page.title;
    const desc = document.createElement("span"); desc.textContent = page.description;
    copy.append(title, desc);
    const arrow = document.createElement("span"); arrow.className = "extension-page-arrow"; arrow.setAttribute("aria-hidden", "true"); arrow.textContent = "→";
    body.append(icon, copy, arrow);
    link.append(top, body);
    links.append(link);
  }
  subsystemSection.append(subsystemHeader, links);
  root.append(ledger, errorBanner, quickBar, quickFeedback, subsystemSection);
  register(rootPath, item.name, root);

  ui.syncCallbacks.push((latest) => {
    const installTag = latest.builtin ? "核心内置" : latest.installed ? "已装载" : "未装载";
    if (!latest.fields.length) {
      credentialDd.textContent = `${installTag} · 无需外部凭据`;
    } else {
      const configuredCount = latest.fields.filter((f) => f.configured).length;
      const missing = latest.fields.filter((f) => f.required && !f.configured).map((f) => f.label);
      credentialDd.textContent = missing.length
        ? `${installTag} · 待配置 (${configuredCount}/${latest.fields.length} · 缺 ${missing.join("、")})`
        : `${installTag} · 参数就绪 (${configuredCount}/${latest.fields.length})`;
    }
    const parts: string[] = [];
    if (latest.channel) parts.push(`Channel(${latest.channel.available ? "可用" : "未连接"})`);
    if (latest.tools.length) parts.push(`Tool ${latest.tools.filter((t) => t.available).length}/${latest.tools.length}`);
    if (latest.skills.length) parts.push(`Skill ${latest.skills.filter((s) => s.available).length}/${latest.skills.length}`);
    if (latest.prompts?.length) parts.push(`Prompt ${latest.prompts.filter((p) => p.available).length}/${latest.prompts.length}`);
    if (latest.lifecycles?.length) parts.push(`Lifecycle ${latest.lifecycles.length}`);
    capabilityDd.textContent = parts.length ? parts.join(" · ") : "无声明能力";

    const missingRequired = latest.fields.some((f) => f.required && !f.configured);
    if (latest.state === "pending_migration" || latest.migration?.status === "pending_migration") {
      quickSummary.textContent = latest.migration?.reason ?? "此星核处于待迁移状态，历史配置与持久数据均已保留，旧运行实例不会自动启动。";
    } else if (!latest.enabled && missingRequired) {
      quickSummary.textContent = "尚未完成必填配置参数；请先进入配置子面板填写并保存必填项后再启用星核。";
    } else if (!latest.enabled) {
      quickSummary.textContent = "星核当前处于停用状态，所有关联能力租约已撤销；本地配置仍受保留，可随时重新启用。";
    } else if (latest.state === "running") {
      if (latest.channel) {
        quickSummary.textContent = latest.channel.available
          ? (latest.id === "qq-bot"
              ? "星核运行中 · QQ 渠道在线，正按入站过滤策略处理消息并维护可用能力。"
              : "星核运行中 · 渠道与已启用能力处于就绪状态。")
          : "星核运行实例已加载，渠道正在建立连接。";
      } else {
        quickSummary.textContent = "无渠道能力星核运行实例已加载，已启用且绑定可信实现的能力当前可按权限调用。";
      }
    } else if (latest.state === "starting") {
      quickSummary.textContent = "正在启动星核运行世代，请稍候观察能力就绪状态。";
    } else if (latest.state === "degraded") {
      quickSummary.textContent = latest.channel && !latest.channel.available
        ? "星核运行实例在线，但外部渠道连接暂不可用，依赖该渠道的能力已自动暂停。"
        : "星核处于受限运行状态，部分能力因依赖不可用而暂未就绪。";
    } else {
      quickSummary.textContent = "星核运行异常，所有能力租约已安全撤销；请检查配置参数或查看运行日志。";
    }
    quickEnable.className = !latest.enabled && !missingRequired && latest.state !== "pending_migration" ? "setup-primary" : "setup-secondary";
    for (const sub of subpageStatusSpans) sub.node.textContent = subsystemLiveSummary(latest, sub.pageKind);
  });

  for (const page of effectiveManagementPages) {
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(page.pageId) || !Object.hasOwn(extensionPageFactories, page.pageKind)) continue;
    const content = document.createElement("div"); content.className = "extension-detail-frame extension-subpage-frame";
    content.append(extensionPageFactories[page.pageKind]!(item, ui));
    register(`${rootPath}/${page.pageId}`, page.title, content);
  }
}

function removeExtensionPages(id: string): void {
  const ui = extensionPages.get(id); if (!ui) return;
  for (const [path, route] of extensionRoutes) {
    if (route.owner === id) {
      extensionRoutes.delete(path);
      dynamicDescriptions.delete(path);
      dynamicEyebrows.delete(path);
    }
  }
  extensionPages.delete(id);
  if (currentPath === extensionPath(id) || currentPath.startsWith(`${extensionPath(id)}/`)) { history.replaceState(null, "", "#/extensions/installed"); renderNavigation("programmatic"); }
  for (const section of ui.sections) { const index = navPages.indexOf(section); if (index >= 0) navPages.splice(index, 1); section.remove(); }
}

function buildInstalledStarcoreCard(item: ExtensionView): HTMLAnchorElement {
  const spec = resolveExtensionStatus(item);
  const card = extensionLink("", extensionPath(item.id), "extension-card");
  card.dataset.tone = spec.tone;

  const top = document.createElement("span"); top.className = "starcore-card-top";
  const kind = document.createElement("span"); kind.className = "starcore-card-kind"; kind.textContent = starcoreCompositionLabel(item);
  const meta = document.createElement("span"); meta.className = "starcore-card-spec"; meta.textContent = `${item.id} · v${item.version}`;
  top.append(kind, meta);

  const body = document.createElement("span"); body.className = "starcore-card-body";
  const icon = document.createElement("span"); icon.className = "extension-icon-box"; icon.append(extensionIcon(starcoreIconKind(item.id)));
  const copy = document.createElement("span"); copy.className = "extension-card-copy";
  // Keep <h2> with the exact item.name so FLIP title transitions match the child page h1 text.
  const title = document.createElement("h2"); title.textContent = item.name;
  const description = document.createElement("p"); description.textContent = item.description;
  const capStrip = document.createElement("span"); capStrip.className = "starcore-cap-strip";
  renderCapabilityStrip(capStrip, item);
  copy.append(title, description, capStrip);
  body.append(icon, copy);

  const foot = document.createElement("span"); foot.className = "starcore-card-foot";
  const status = createStatusBadge(spec);
  const action = document.createElement("span"); action.className = "starcore-card-action"; action.textContent = "管理面板 →";
  foot.append(status.element, action);

  card.append(top, body, foot);
  extensionListCards.set(item.id, { card, status, capStrip, kindNode: kind });
  return card;
}

function buildAvailableBayCard(item: ExtensionView): HTMLElement {
  const bay = document.createElement("article"); bay.className = "extension-bay-card";
  const top = document.createElement("div"); top.className = "starcore-card-top";
  const kind = document.createElement("span"); kind.className = "starcore-card-kind"; kind.textContent = starcoreCompositionLabel(item);
  const meta = document.createElement("span"); meta.className = "starcore-card-spec"; meta.textContent = `${item.id} · v${item.version}`;
  top.append(kind, meta);

  const body = document.createElement("div"); body.className = "starcore-card-body";
  const icon = document.createElement("span"); icon.className = "extension-icon-box"; icon.append(extensionIcon(starcoreIconKind(item.id)));
  const copy = document.createElement("div"); copy.className = "extension-card-copy";
  const title = document.createElement("h3"); title.textContent = item.name;
  const description = document.createElement("p"); description.textContent = item.description;
  const capStrip = document.createElement("div"); capStrip.className = "starcore-cap-strip";
  renderCapabilityStrip(capStrip, item);
  copy.append(title, description, capStrip);
  body.append(icon, copy);

  const isPendingMigration = item.state === "pending_migration" || item.migration?.status === "pending_migration";
  const foot = document.createElement("div"); foot.className = "extension-bay-foot";
  const status = createStatusBadge(
    isPendingMigration
      ? { tone: "unconfigured", label: "待迁移", detail: "契约升级中" }
      : { tone: "unconfigured", label: "未装载", detail: item.bundled ? "随发行包分发" : "受信任星核包" },
  );
  const install = document.createElement("button");
  install.type = "button";
  install.className = "setup-primary";
  install.textContent = `装载 ${item.name}`;
  install.addEventListener("click", () => { void extensionAction(item.id, "install", {}); });
  foot.append(status.element, install);

  bay.append(top, body, foot);
  return bay;
}

function buildExtensionList(items: ExtensionView[]): void {
  extensionList.replaceChildren();
  extensionAvailableList.replaceChildren();
  extensionListCards.clear();

  const installed = items.filter((item) => item.installed);
  if (!installed.length) {
    const empty = document.createElement("div");
    empty.className = "sd-empty-bay";
    empty.textContent = "尚未装载任何星核模块，可从下方槽位添加。";
    extensionList.append(empty);
  }
  for (const item of installed) extensionList.append(buildInstalledStarcoreCard(item));

  const available = items.filter((item) => !item.installed);
  extensionAvailableGroup.hidden = available.length === 0;
  for (const item of available) extensionAvailableList.append(buildAvailableBayCard(item));
}

const navigationTestStarId = "navigation-test-star";
function buildNavigationTestCard(): HTMLAnchorElement {
  const card = extensionLink("", extensionPath(navigationTestStarId), "extension-card is-diagnostic");
  const top = document.createElement("span"); top.className = "starcore-card-top";
  const kind = document.createElement("span"); kind.className = "starcore-card-kind"; kind.textContent = "诊断模块 · 本地页面";
  const meta = document.createElement("span"); meta.className = "starcore-card-spec"; meta.textContent = "L1 → L5 STACK TEST";
  top.append(kind, meta);

  const body = document.createElement("span"); body.className = "starcore-card-body";
  const icon = document.createElement("span"); icon.className = "extension-icon-box"; icon.append(extensionIcon("starcore-diagnostic"));
  const copy = document.createElement("span"); copy.className = "extension-card-copy";
  const title = document.createElement("h2"); title.textContent = "导航测试星核";
  const description = document.createElement("p"); description.textContent = "用于验证五级活动工作平面的堆叠边距、粘性祖先导轨与跨级返回动效。";
  copy.append(title, description);
  body.append(icon, copy);

  const foot = document.createElement("span"); foot.className = "starcore-card-foot";
  const status = createStatusBadge({ tone: "disabled", label: "本地基准", detail: "5 级深度链路" });
  const action = document.createElement("span"); action.className = "starcore-card-action"; action.textContent = "展开层级 →";
  foot.append(status.element, action);

  card.append(top, body, foot);
  return card;
}
function registerNavigationTestStar(): void {
  const id = navigationTestStarId;
  if (!extensionDiagnosticList.childElementCount) extensionDiagnosticList.append(buildNavigationTestCard());
  if (extensionRoutes.has(extensionPath(id))) return;
  const register = (path: string, title: string, parentPath: string, descriptionText: string, eyebrowText: string, content: HTMLElement, isRoot = false): void => {
    dynamicDescriptions.set(path, descriptionText);
    dynamicEyebrows.set(path, eyebrowText);
    const section = document.createElement("section"); section.className = "nav-page content-section extension-detail"; section.dataset.page = path; section.hidden = true; section.inert = true;
    if (isRoot) section.append(content);
    else {
      const frame = document.createElement("div"); frame.className = "extension-detail-frame extension-subpage-frame"; frame.append(content); section.append(frame);
    }
    pageStage.append(section); navPages.push(section);
    extensionRoutes.set(path, { page: { label: title, path }, section, owner: id, parentPath });
  };
  const root = extensionPath(id);
  const rootContent = document.createElement("div"); rootContent.className = "extension-detail-frame extension-overview-frame";
  const links = document.createElement("div"); links.className = "extension-page-links";
  const firstPath = `${root}/level-1`;
  const firstLink = extensionLink("", firstPath, "extension-page-link");
  const firstTop = document.createElement("span"); firstTop.className = "extension-page-top";
  const firstKind = document.createElement("span"); firstKind.textContent = "STACK LEVEL 01";
  const firstMeta = document.createElement("span"); firstMeta.textContent = "1 / 5";
  firstTop.append(firstKind, firstMeta);
  const firstBody = document.createElement("span"); firstBody.className = "extension-page-body";
  const firstIcon = document.createElement("span"); firstIcon.className = "extension-icon-box"; firstIcon.append(extensionIcon("starcore-diagnostic"));
  const firstCopy = document.createElement("span"); firstCopy.className = "extension-page-copy";
  const firstTitle = document.createElement("strong"); firstTitle.textContent = "第 1 层";
  const firstDescription = document.createElement("span"); firstDescription.textContent = "进入五级工作平面链，观察逐层收进与返回导轨。";
  const firstArrow = document.createElement("span"); firstArrow.className = "extension-page-arrow"; firstArrow.setAttribute("aria-hidden", "true"); firstArrow.textContent = "→";
  firstCopy.append(firstTitle, firstDescription); firstBody.append(firstIcon, firstCopy, firstArrow); firstLink.append(firstTop, firstBody); links.append(firstLink);
  rootContent.append(links);
  register(root, "导航测试星核", "/extensions/installed", "沿着子页面逐层进入，用于检查深层标题基准线与跨级返回导航。", "DIAGNOSTIC MODULE · STACK ROOT", rootContent, true);
  for (let depth = 1; depth <= 5; depth++) {
    const path = `${root}/level-${depth}`;
    const parentPath = depth === 1 ? root : `${root}/level-${depth - 1}`;
    const content = document.createElement("div");
    if (depth < 5) {
      const nextLinks = document.createElement("div"); nextLinks.className = "extension-page-links";
      const link = extensionLink("", `${root}/level-${depth + 1}`, "extension-page-link");
      const top = document.createElement("span"); top.className = "extension-page-top";
      const kind = document.createElement("span"); kind.textContent = `STACK LEVEL 0${depth + 1}`;
      const meta = document.createElement("span"); meta.textContent = `${depth + 1} / 5`;
      top.append(kind, meta);
      const body = document.createElement("span"); body.className = "extension-page-body";
      const icon = document.createElement("span"); icon.className = "extension-icon-box"; icon.append(extensionIcon("starcore-diagnostic"));
      const copy = document.createElement("span"); copy.className = "extension-page-copy";
      const title = document.createElement("strong"); title.textContent = `第 ${depth + 1} 层`;
      const hint = document.createElement("span"); hint.textContent = "继续展开下一级活动工作平面。";
      const arrow = document.createElement("span"); arrow.className = "extension-page-arrow"; arrow.setAttribute("aria-hidden", "true"); arrow.textContent = "→";
      copy.append(title, hint); body.append(icon, copy, arrow); link.append(top, body); nextLinks.append(link); content.append(nextLinks);
    } else {
      const terminal = document.createElement("div");
      terminal.className = "sd-empty-bay";
      terminal.textContent = "已到达第 5 层工作平面末端。可点击上方任意祖先导轨直接跨级返回。";
      content.append(terminal);
    }
    register(
      path,
      `第 ${depth} 层`,
      parentPath,
      `第 ${depth} 级堆叠工作平面（共 5 级），上方保留完整祖先边缘与返回导轨。`,
      `STACK VERIFICATION · DEPTH ${depth} OF 5`,
      content,
    );
  }
}
async function refreshExtensions(): Promise<void> {
  registerNavigationTestStar();
  try {
    const data = await extensionRequest("/api/v1/extensions") as { extensions: ExtensionView[] };
    if (!Array.isArray(data.extensions)) throw new Error("扩展状态不可用。");
    const installed = data.extensions.filter((item) => item.installed);
    const enabledCount = installed.filter((item) => item.enabled).length;
    const readyCount = installed.filter((item) => item.enabled && item.state === "running" && (!item.channel || item.channel.available)).length;
    const availableCount = data.extensions.length - installed.length;
    starcoreCountInstalled.textContent = String(installed.length).padStart(2, "0");
    starcoreCountEnabled.textContent = String(enabledCount).padStart(2, "0");
    starcoreCountConnected.textContent = String(readyCount).padStart(2, "0");
    starcoreCountAvailable.textContent = String(availableCount).padStart(2, "0");
    getElement<HTMLElement>("overview-extensions").textContent = installed.length ? `${installed.length} 个已装载 · ${readyCount} 个运行就绪` : "尚未装载星核";
    const signature = data.extensions.map((item) => `${item.id}:${item.installed}:${item.tools.length}:${item.skills.length}:${item.prompts?.length ?? 0}`).join("|");
    if (signature !== extensionSignature) { buildExtensionList(data.extensions); extensionSignature = signature; }
    for (const id of extensionPages.keys()) if (!data.extensions.some((item) => item.id === id && item.installed)) removeExtensionPages(id);
    for (const item of data.extensions) if (item.installed && !extensionPages.has(item.id)) registerExtensionPages(item);
    extensionsResolved = true;
    resumeResolvedExtensionNavigation();
    if (currentPath.startsWith("/extensions/installed")) {
      const eyebrowText = dynamicEyebrows.get(currentPath) ?? "";
      pageEyebrow.textContent = eyebrowText;
      pageEyebrow.hidden = !eyebrowText;
      pageDescription.textContent = dynamicDescriptions.get(currentPath) ?? pageDescriptions[currentPath] ?? "管理星核运行状态、参数与组合能力。";
    }
    for (const item of data.extensions) {
      const spec = resolveExtensionStatus(item);
      const cardRef = extensionListCards.get(item.id);
      if (cardRef) {
        cardRef.card.dataset.tone = spec.tone;
        cardRef.status.update(spec);
        cardRef.kindNode.textContent = starcoreCompositionLabel(item);
        renderCapabilityStrip(cardRef.capStrip, item);
      }
      const ui = extensionPages.get(item.id); if (!ui) continue;
      for (const badge of ui.statuses) badge.update(spec);
      const errMsg = item.error ?? (item.state === "pending_migration" ? item.migration?.reason : undefined) ?? "";
      for (const node of ui.errors) {
        node.textContent = errMsg;
        node.hidden = !errMsg;
      }
      const pendingMigration = item.state === "pending_migration" || item.migration?.status === "pending_migration";
      for (const btn of ui.enables) btn.disabled = item.enabled || pendingMigration;
      for (const btn of ui.disables) btn.disabled = !item.enabled;
      for (const field of item.fields) {
        const entry = ui.fields.get(field.key);
        if (!entry) continue;
        entry.meta.dataset.configured = String(field.configured);
        entry.meta.textContent = `${field.required ? "必填" : "可选"} · ${field.configured ? "已配置" : "未配置"}`;
        if (entry.note) entry.note.textContent = field.configured ? `${field.label} 已配置；留空不会覆盖现有密钥。` : `${field.label} 尚未配置。`;
      }
      for (const tool of item.tools) {
        const entry = ui.tools.get(tool.name);
        if (!entry) continue;
        entry.status.update({
          tone: tool.available ? "connected" : tool.trusted === false ? "unconfigured" : tool.enabled ? "pending" : "disabled",
          label: tool.enabled ? "已启用" : "已停用",
          detail: toolUnavailableDetail(tool),
        });
        entry.toggle.textContent = tool.enabled ? "停用" : "启用";
        entry.toggle.dataset.enabled = String(tool.enabled);
        entry.toggle.disabled = pendingMigration;
      }
      for (const skill of item.skills) {
        const entry = ui.skills.get(skill.id);
        if (!entry) continue;
        entry.status.update(resolveSkillStatusSpec(skill));
        entry.toggle.textContent = skill.enabled ? "停用" : "启用";
        entry.toggle.dataset.enabled = String(skill.enabled);
        entry.toggle.disabled = !item.installed || pendingMigration;
      }
      for (const prompt of item.prompts ?? []) {
        const entry = ui.prompts.get(prompt.id);
        if (!entry) continue;
        entry.status.update(
          prompt.status === "incompatible"
            ? { tone: "error", label: "契约不兼容", detail: "不能加载" }
            : !prompt.trusted
              ? { tone: "unconfigured", label: "已声明", detail: "未绑定可信正文" }
              : prompt.available
                ? { tone: "connected", label: "已启用", detail: "按范围注入" }
                : prompt.enabled
                  ? { tone: "pending", label: "已启用", detail: "等待星核运行" }
                  : { tone: "disabled", label: "已停用" },
        );
        entry.toggle.textContent = prompt.enabled ? "停用" : "启用";
        entry.toggle.dataset.enabled = String(prompt.enabled);
        entry.toggle.disabled = pendingMigration;
      }
      for (const sync of ui.syncCallbacks) sync(item);
    }
    window.dispatchEvent(new Event("stardust-channel-tools-changed"));
  } catch (error) {
    getElement<HTMLElement>("overview-extensions").textContent = "扩展状态读取失败";
    extensionFeedback.textContent = error instanceof Error ? error.message : "无法读取扩展状态。";
    extensionsResolved = true;
    resumeResolvedExtensionNavigation();
  }
}
function resumeResolvedExtensionNavigation(): void {
  const target=location.hash.slice(1);
  if (currentPath && (!target.startsWith("/extensions/installed/") || currentPath === target)) return;
  const origin=deferredNavigationOrigin(pendingNavigationOrigin,currentPath);
  pendingNavigationOrigin=null;
  navigationDebug.log("navigation-resumed", {from:currentPath,to:target,origin});
  renderNavigation(origin);
}
function showExtensions(): void {
  if (extensionsLoaded) return;
  extensionsLoaded = true; void refreshExtensions();
  setInterval(() => { if (!document.hidden) void refreshExtensions(); }, 5000);
}


type BrowserLog = { id: number; timestamp: string; level: string; source: string; message: string; details?: Record<string, unknown> };
type LogHistory = { entries: BrowserLog[]; oldest: number; latest: number; gap: boolean; instanceId: string };
const logList = getElement<HTMLElement>("log-list");
const logConnection = getElement<HTMLElement>("log-connection");
const logPause = getElement<HTMLButtonElement>("log-pause");
const logCopy = getElement<HTMLButtonElement>("log-copy");
const logClear = getElement<HTMLButtonElement>("log-clear");
const maxVisibleLogs = 500;
let displayedLogs: BrowserLog[] = [];
let pendingLogs: BrowserLog[] = [];
let logCursor = 0;
let logInstance = "";
let logStream: EventSource | undefined;
let logGeneration = 0;
let logActive = false;
let logPaused = false;
let logFollow = true;
let logGap = false;
let logFrame = 0;
function logLine(entry: BrowserLog): string {
  return `${new Date(entry.timestamp).toLocaleTimeString("zh-CN", { hour12: false })} ${entry.level} [${entry.source}] ${entry.message}`;
}
function hasVisibleLogDetails(entry: BrowserLog): boolean {
  return Boolean(entry.details && Object.keys(entry.details).length && (entry.level === "ERROR" || (entry.source === "qq-bot" && typeof entry.details.rawEventType === "string")));
}
function renderQueuedLogs(): void {
  logFrame = 0;
  if (logPaused || !pendingLogs.length) return;
  const batch = pendingLogs; pendingLogs = [];
  const fragment = document.createDocumentFragment();
  for (const entry of batch) {
    const row = document.createElement("div"); row.className = "log-entry"; row.dataset.level = entry.level;
    const line = document.createElement("div"); line.textContent = logLine(entry); row.append(line);
    if (hasVisibleLogDetails(entry)) {
      const details = document.createElement("details"); const summary = document.createElement("summary"); summary.textContent = "诊断详情";
      const pre = document.createElement("pre"); pre.textContent = JSON.stringify(entry.details, null, 2); details.append(summary, pre); row.append(details);
    }
    fragment.append(row); displayedLogs.push(entry);
  }
  logList.append(fragment);
  while (displayedLogs.length > maxVisibleLogs) { displayedLogs.shift(); logList.firstElementChild?.remove(); }
  if (logFollow) logList.scrollTop = logList.scrollHeight;
}
function acceptLog(entry: BrowserLog): void {
  if (!Number.isSafeInteger(entry.id) || entry.id <= logCursor) return;
  logCursor = entry.id;
  pendingLogs.push(entry);
  if (pendingLogs.length > maxVisibleLogs) { pendingLogs.shift(); logGap = true; logConnection.textContent = "显示缓冲已满，部分较早日志已被丢弃"; }
  if (!logPaused && !logFrame) logFrame = requestAnimationFrame(renderQueuedLogs);
}
async function startLogStream(): Promise<void> {
  const generation = ++logGeneration;
  logConnection.textContent = "正在连接日志服务…";
  try {
    const response = await fetch(`/api/v1/logs?after=${logCursor}&limit=${logCursor ? 1000 : 200}`, { cache: "no-store", signal: AbortSignal.timeout(5000) });
    if (!response.ok) throw new Error();
    const history = await response.json() as LogHistory;
    if (!logActive || generation !== logGeneration) return;
    if (!Array.isArray(history.entries) || typeof history.instanceId !== "string") throw new Error();
    if ((logInstance && logInstance !== history.instanceId) || logCursor > history.latest) {
      logCursor = 0; displayedLogs = []; pendingLogs = []; logList.replaceChildren();
      logInstance = history.instanceId; void startLogStream(); return;
    }
    logInstance = history.instanceId;
    if (history.gap) logGap = true;
    for (const entry of history.entries) acceptLog(entry);
    logCursor = Math.max(logCursor, history.latest);
    const stream = new EventSource(`/api/v1/logs/stream?after=${logCursor}&instance=${encodeURIComponent(logInstance)}`);
    logStream = stream;
    stream.onopen = () => { if (generation === logGeneration) logConnection.textContent = logGap ? "日志服务已连接；部分较早日志已被淘汰" : "日志服务已连接"; };
    stream.onmessage = (event) => { try { acceptLog(JSON.parse(event.data) as BrowserLog); } catch { logConnection.textContent = "收到无法识别的日志"; } };
    stream.addEventListener("gap", () => { logGap = true; logConnection.textContent = "部分较早日志已被淘汰"; });
    stream.addEventListener("reset", () => {
      if (generation !== logGeneration) return;
      stream.close(); logStream = undefined; logCursor = 0; logInstance = ""; displayedLogs = []; pendingLogs = []; logList.replaceChildren();
      void startLogStream();
    });
    stream.onerror = () => { if (generation === logGeneration) logConnection.textContent = "日志连接中断，正在重连…"; };
  } catch {
    if (logActive && generation === logGeneration) {
      logConnection.textContent = "无法连接日志服务，正在重试…";
      window.setTimeout(() => { if (logActive && generation === logGeneration) void startLogStream(); }, 3000);
    }
  }
}
function syncLogPage(): void {
  const active = location.hash.slice(1) === "/model/logs";
  if (active === logActive) return;
  logActive = active;
  if (active) void startLogStream();
  else { logGeneration++; logStream?.close(); logStream = undefined; logConnection.textContent = "日志服务未连接"; }
}
logList.addEventListener("scroll", () => { logFollow = logList.scrollHeight - logList.clientHeight - logList.scrollTop < 20; });
logPause.addEventListener("click", () => { logPaused = !logPaused; logPause.textContent = logPaused ? "恢复更新" : "暂停更新"; if (!logPaused && !logFrame) logFrame = requestAnimationFrame(renderQueuedLogs); });
logClear.addEventListener("click", () => { displayedLogs = []; pendingLogs = []; logList.replaceChildren(); logFollow = true; });
logCopy.addEventListener("click", () => {
  const text = displayedLogs.map((entry) => `${logLine(entry)}${hasVisibleLogDetails(entry) ? `\n${JSON.stringify(entry.details, null, 2)}` : ""}`).join("\n");
  if (!navigator.clipboard) { logConnection.textContent = "无法复制日志"; return; }
  void navigator.clipboard.writeText(text).then(() => { logConnection.textContent = "日志已复制"; }).catch(() => { logConnection.textContent = "无法复制日志"; });
});
window.addEventListener("hashchange", syncLogPage);
window.addEventListener("pagehide", () => { logGeneration++; logStream?.close(); logStream = undefined; logActive = false; });
window.addEventListener("pageshow", syncLogPage);
syncLogPage();
