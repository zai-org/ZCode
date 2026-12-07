import { useLayoutEffect, type RefObject } from "react";
import type { ProjectTaskRef } from "@/project-sidebar/contract.js";
import { buildTaskWorkspaceKey } from "@/lib/taskQueryCache.js";
import { taskKey } from "@/project-sidebar/grouped/ids.js";

export function matchesRevealTask(task: ProjectTaskRef, target: ProjectTaskRef): boolean {
  return (
    task.taskId === target.taskId &&
    buildTaskWorkspaceKey(task.workspacePath, task.workspaceIdentity) ===
      buildTaskWorkspaceKey(target.workspacePath, target.workspaceIdentity)
  );
}

function findRow(viewport: HTMLElement, target: ProjectTaskRef) {
  const normalKey = `${buildTaskWorkspaceKey(target.workspacePath, target.workspaceIdentity)}:${target.taskId}`;
  const groupedKey = encodeURIComponent(taskKey(target));
  return viewport.querySelector<HTMLElement>(
    `[data-task-item-key="${CSS.escape(normalKey)}"], [data-task-item-key="${CSS.escape(groupedKey)}"]`,
  );
}

/** 优先保留最近的父标题，再尝试纳入更上层标题；空间不足时只保证目标行。 */
function revealRow(viewport: HTMLElement, row: HTMLElement) {
  const viewportRect = viewport.getBoundingClientRect();
  const rowRect = row.getBoundingClientRect();
  const height = viewport.clientHeight;
  const margin = 24; // 与 ScrollFadeViewport 的渐隐区域一致。
  let top = rowRect.top;
  const bottom = rowRect.bottom;
  const headers = [
    row.closest("[data-project-id]")?.querySelector('[data-testid="virtual-project-toggle"]'),
    row.closest("[data-grouped-group-item-id]")?.querySelector("[data-grouped-group-header-id]"),
    row
      .closest('[data-testid="project-section"], [data-testid="conversation-section"]')
      ?.querySelector("[data-purpose-section-drag-trigger]"),
  ];
  for (const header of headers) {
    if (!header) continue;
    const candidate = Math.min(top, header.getBoundingClientRect().top);
    if (bottom - candidate <= height) top = candidate;
  }
  // 两者已完整可见时不移动；必须滚动时尽可能避开两端渐隐，但不能牺牲父标题。
  const inset = Math.min(margin, Math.max(0, (height - (bottom - top)) / 2));
  const current = viewport.scrollTop;
  const maxScrollTop = Math.max(0, viewport.scrollHeight - height);
  const min = Math.max(
    0,
    Math.min(maxScrollTop, current + bottom - viewportRect.top - height + inset),
  );
  const max = Math.max(0, Math.min(maxScrollTop, current + top - viewportRect.top - inset));
  const next = Math.min(max, Math.max(min, current));
  if (Math.abs(next - current) <= 0.5) return false;
  viewport.scrollTop = next;
  return Math.abs(viewport.scrollTop - current) > 0.5;
}

/** 等真实 DOM 与展开动画完成，不用定时器猜项目何时刷新，也不滚动其它容器。 */
export function useRevealTaskInViewport(
  sidebarRef: RefObject<HTMLElement | null>,
  viewportRef: RefObject<HTMLDivElement | null>,
  task: ProjectTaskRef | null,
  pending: boolean,
  finish: () => void,
) {
  useLayoutEffect(() => {
    const element = viewportRef.current;
    const sidebar = sidebarRef.current;
    if (!pending || !element || !sidebar) return;
    const viewport = element;
    let frame = 0;
    let done = false;
    let scrolled = false;
    let stableGeometry: string | null = null;
    const complete = () => {
      if (done) return;
      done = true;
      finish();
    };
    const schedule = () => {
      if (!frame && !done) frame = requestAnimationFrame(attempt);
    };
    function attempt() {
      frame = 0;
      if (done || !task || !viewport.clientHeight) return;
      const row = findRow(viewport, task);
      if (!row || !row.getBoundingClientRect().height) return;
      for (
        let parent = row.parentElement;
        parent && parent !== viewport;
        parent = parent.parentElement
      ) {
        // 真实 E2E 中任务行的 ContextMenuTrigger 始终带 data-state=closed；
        // 只有折叠内容容器的状态和高度动画才会影响定位布局。
        if (!parent.matches('[data-slot="collapsible-content"], [data-grouped-group-content-id]'))
          continue;
        if (
          parent.getAttribute("data-state") === "closed" ||
          parent.getAttribute("aria-hidden") === "true"
        )
          return;
        if (parent.getAnimations().some((animation) => animation.playState === "running")) {
          schedule();
          return;
        }
      }
      // 虚拟列表会在滚动后挂载并测量附近行，估算高度可能让目标行再次偏出视口。
      // 保留本次定位的渲染资格，下一布局帧复核实测位置；位置满足后才消费，不持续跟随。
      if (revealRow(viewport, row)) {
        scrolled = true;
        stableGeometry = null;
        schedule();
        return;
      }
      if (scrolled) {
        // scroll 事件会先于虚拟器的新行测量提交。帧采样曾看到首次到达目标位置，
        // 下一帧仍旧，随后总高度改变 58px，目标行又露出视口。确认实测布局稳定再释放 rangeExtractor。
        const rect = row.getBoundingClientRect();
        const geometry = JSON.stringify([
          viewport.scrollTop,
          viewport.scrollHeight,
          viewport.clientHeight,
          rect.top,
          rect.bottom,
        ]);
        if (stableGeometry !== geometry) {
          stableGeometry = geometry;
          schedule();
          return;
        }
      }
      complete();
    }
    const observer = new MutationObserver(schedule);
    if (task)
      observer.observe(viewport, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ["data-state", "aria-hidden", "style"],
      });
    const resize = new ResizeObserver(schedule);
    if (task) {
      resize.observe(viewport);
      if (viewport.firstElementChild) resize.observe(viewport.firstElementChild);
    }
    const events = ["wheel", "pointerdown", "keydown"] as const;
    // 吸顶分组头部通过 portal 挂在 viewport 之外；用户在整个侧栏的操作都取消定位。
    for (const event of events) sidebar.addEventListener(event, complete, { capture: true });
    schedule();
    return () => {
      done = true;
      cancelAnimationFrame(frame);
      observer.disconnect();
      resize.disconnect();
      for (const event of events) sidebar.removeEventListener(event, complete, { capture: true });
    };
  }, [sidebarRef, viewportRef, task, pending, finish]);
}
