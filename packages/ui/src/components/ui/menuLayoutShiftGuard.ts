import { useCallback, useEffect, useRef } from "react";

/** 菜单布局变化后，这段时间内点在「位置变了的项」上的指针点击直接吞掉。 */
export const MENU_LAYOUT_SHIFT_GUARD_MS = 400;
/** click 必须紧跟 pointerup 才算指针点击；键盘 Enter 触发的 click 不拦。 */
const POINTER_CLICK_WINDOW_MS = 120;

export function shouldSwallowMenuClick({
  now,
  lastShiftAt,
  lastPointerUpAt,
}: {
  now: number;
  lastShiftAt: number | null;
  lastPointerUpAt: number | null;
}) {
  if (lastShiftAt === null || lastPointerUpAt === null) return false;
  if (now - lastPointerUpAt > POINTER_CLICK_WINDOW_MS) return false;
  return lastPointerUpAt - lastShiftAt < MENU_LAYOUT_SHIFT_GUARD_MS;
}

/**
 * 异步内容（如系统关联应用）回来后菜单会长高，用户瞄准的项被挤走，手已经按下去就点到了别的项。
 * 监听菜单内容高度：变化后的短时间内吞掉指针点击，菜单保持打开，用户看清后再点。
 */
/** 菜单布局指纹：内容高度 + 声明了 data-menu-layout-key 的项的顺序（同高度换项也算变化）。 */
function layoutSignature(node: HTMLElement) {
  const keys = Array.from(node.querySelectorAll("[data-menu-layout-key]"), (item) =>
    item.getAttribute("data-menu-layout-key"),
  );
  return `${node.scrollHeight}|${keys.join("\u0000")}`;
}

const MENU_ITEM_SELECTOR = '[role="menuitem"], [role="menuitemcheckbox"], [role="menuitemradio"]';

/**
 * 各菜单项「在哪个高度显示什么」。按位置 + 文字比对而不是按 DOM 节点：
 * 菜单在加载态切换时可能整段重挂，同一高度上仍是同一项（如「打开」）就不算挪动。
 * offsetTop 不含弹出动画的缩放。
 */
function itemSlots(node: HTMLElement) {
  const slots = new Map<Element, string>();
  for (const item of node.querySelectorAll<HTMLElement>(MENU_ITEM_SELECTOR))
    slots.set(item, `${item.offsetTop}|${item.textContent?.trim() ?? ""}`);
  return slots;
}

/** 焦点在菜单内的输入框（搜索过滤）时，高度变化是用户自己打字造成的，不算「内容挪走」。 */
function isTypingInside(node: HTMLElement) {
  const active = node.ownerDocument.activeElement;
  if (!active || !node.contains(active)) return false;
  return (
    active instanceof HTMLInputElement ||
    active instanceof HTMLTextAreaElement ||
    (active as HTMLElement).isContentEditable
  );
}

// jsdom 等无 rAF 的环境退回定时器，避免菜单在测试/非浏览器环境里直接报错。
const requestFrame = (callback: () => void): number =>
  typeof requestAnimationFrame === "function"
    ? requestAnimationFrame(callback)
    : (setTimeout(callback, 16) as unknown as number);
const cancelFrame = (frame: number) =>
  typeof cancelAnimationFrame === "function"
    ? cancelAnimationFrame(frame)
    : clearTimeout(frame as unknown as ReturnType<typeof setTimeout>);

interface ObservedMenu<E extends HTMLElement> {
  node: E;
  signature: string;
  slots: Set<string>;
  /** 最近一次变化里位置变了（或新出现）的项；只拦点在这些项上的点击。 */
  moved: Set<Element>;
  /** 首帧之前（样式、定位尚未落定）的变化用户看不到，不算挪动。 */
  ready: boolean;
  frame?: number;
  settleTimer?: ReturnType<typeof setTimeout>;
  disconnect: () => void;
}

export function useMenuLayoutShiftGuard<E extends HTMLElement>(forwardedRef?: React.Ref<E>) {
  const lastShiftAt = useRef<number | null>(null);
  const lastPointerUpAt = useRef<number | null>(null);
  const observed = useRef<ObservedMenu<E> | null>(null);

  const check = useCallback(() => {
    const current = observed.current;
    if (!current?.ready) return;
    // 菜单关闭（退场动画、卸载）时高度归零不是「内容挪了」，不能拦下一次打开的点击。
    if (!current.node.isConnected || current.node.getAttribute("data-state") === "closed") return;
    const next = layoutSignature(current.node);
    if (next === current.signature) return;
    current.signature = next;
    const slots = itemSlots(current.node);
    const moved = new Set<Element>();
    for (const [item, slot] of slots) if (!current.slots.has(slot)) moved.add(item);
    current.slots = new Set(slots.values());
    if (isTypingInside(current.node) || moved.size === 0) return;
    current.moved = moved;
    lastShiftAt.current = performance.now();
    // 防误点窗口对外可见：E2E 和调试据此等菜单稳定后再点。
    current.node.setAttribute("data-layout-settling", "");
    if (current.settleTimer) clearTimeout(current.settleTimer);
    const node = current.node;
    current.settleTimer = setTimeout(() => {
      node.removeAttribute("data-layout-settling");
    }, MENU_LAYOUT_SHIFT_GUARD_MS);
  }, []);

  const ref = useCallback(
    (node: E | null) => {
      if (typeof forwardedRef === "function") forwardedRef(node);
      else if (forwardedRef) (forwardedRef as React.MutableRefObject<E | null>).current = node;
      // Radix 每次渲染都会重新挂 ref（先 null 再同一节点）；同一节点沿用基线和观察者，
      // 变化交给 Mutation/ResizeObserver，不在每次渲染里强制读布局。
      if (!node || observed.current?.node === node) return;
      observed.current?.disconnect();
      observed.current = null;
      // 每次打开都是新节点：上一次打开留下的时间戳不能延续到这次。
      lastShiftAt.current = null;
      lastPointerUpAt.current = null;
      if (typeof MutationObserver === "undefined") return;
      const mutations = new MutationObserver(check);
      mutations.observe(node, { childList: true, subtree: true });
      const resize = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(check);
      resize?.observe(node);
      const state: ObservedMenu<E> = {
        node,
        signature: "",
        slots: new Set(),
        moved: new Set(),
        ready: false,
        disconnect: () => {
          mutations.disconnect();
          resize?.disconnect();
          if (state.settleTimer) clearTimeout(state.settleTimer);
          if (state.frame !== undefined) cancelFrame(state.frame);
        },
      };
      observed.current = state;
      // 基线在菜单第一次绘制时拍：挂载瞬间的布局可能还没应用样式与定位。
      state.frame = requestFrame(() => {
        state.frame = undefined;
        state.signature = layoutSignature(node);
        state.slots = new Set(itemSlots(node).values());
        state.ready = true;
      });
    },
    [check, forwardedRef],
  );

  useEffect(() => () => observed.current?.disconnect(), []);

  const onPointerUpCapture = useCallback(() => {
    lastPointerUpAt.current = performance.now();
  }, []);

  const onClickCapture = useCallback((event: React.MouseEvent) => {
    // 位置没动的项（例如变化区域上方的「打开」）照常响应。
    const item = (event.target as Element | null)?.closest?.(MENU_ITEM_SELECTOR);
    if (!item || !observed.current?.moved.has(item)) return;
    if (
      shouldSwallowMenuClick({
        now: performance.now(),
        lastShiftAt: lastShiftAt.current,
        lastPointerUpAt: lastPointerUpAt.current,
      })
    ) {
      event.preventDefault();
      event.stopPropagation();
    }
  }, []);

  return { ref, onPointerUpCapture, onClickCapture };
}
