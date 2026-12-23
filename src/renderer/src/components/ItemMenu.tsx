import { Button as AntButton, Dropdown, type MenuProps } from "antd";
import { useEffect, useId, useLayoutEffect, useRef, useState, type HTMLAttributes, type MutableRefObject, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { clampedBy, isMenuMoveKey, keepsReadingMenu, menuTrigger, movedBy, pendingItem, type MenuMoveKey, type MenuPoint } from "../lib/itemMenu";
import { Icon, type IconName } from "./Icon";
import "./Button.css";
import "./ItemMenu.css";

/** A submenu's arrow is drawn, not read: its item is named by its label alone. */
const submenuArrow = <Icon name="chevron-right" size={14} className="px-item-menu-arrow" />;

/**
 * How a menu stays inside the window: it flips to the other side of its pointer or button when there is no room, and
 * moves along the edge when neither side has room. A menu taller than the window scrolls inside itself (`ItemMenu.css`).
 * antd types this option with the flips only, but hands the whole object to the trigger, which also reads the shifts.
 */
const FIT_IN_WINDOW = { adjustX: 1 as const, adjustY: 1 as const, shiftX: true, shiftY: true };

/**
 * A submenu opens beside its menu, never over it: on the right of its item, on the left when the right has no room, and
 * moved up when it would end below the window, as desktop menus do. The offset takes it past the menu's 6px padding with
 * a 4px gap, and lines its first item up with the item it grows from; on the left the trigger mirrors it.
 */
const submenuPlacements: MenuProps["builtinPlacements"] = {
  rightTop: { points: ["tl", "tr"], offset: [10, -6], overflow: { adjustX: 1, shiftX: true, shiftY: true } },
};

/** The room a submenu keeps from the window's edges and from the item it grows from. */
const EDGE = 8;
const GAP = 4;

/**
 * When neither side of the menu has room for a submenu (a very narrow window), the trigger moves it along the window's
 * edge and over its menu. It then moves down below the item that opened it, or above it when there is more room there,
 * so that item stays in sight, kept inside the window, and it scrolls inside itself when it is taller than that room. The card inside the
 * submenu is moved, not the box the trigger places, so the trigger's next alignment does not undo it.
 *
 * The answer comes from what does not depend on the answer: the menu's box, the row that opened the submenu, the window
 * and the submenu's natural size (its content's height, whatever limit it has now). Where the trigger placed the box and
 * how tall the limit made it never enter the decision, so the same inputs give the same result and the placement
 * settles, instead of limiting the box, measuring the shorter box, lifting the limit and starting again.
 */
function keepOpenerInSight(root: HTMLElement) {
  for (const popup of root.querySelectorAll<HTMLElement>(".ant-dropdown-menu-submenu-popup:not(.ant-dropdown-menu-submenu-hidden)")) {
    const card = popup.querySelector<HTMLElement>(":scope > ul");
    const opener = root.querySelector<HTMLElement>(
      ".ant-dropdown-menu-root > .ant-dropdown-menu-submenu-open > .ant-dropdown-menu-submenu-title",
    );
    const menu = opener?.closest<HTMLElement>(".ant-dropdown-menu-root");
    if (!card || !opener || !menu) continue;
    const box = popup.getBoundingClientRect();
    const row = opener.getBoundingClientRect();
    const sides = menu.getBoundingClientRect();
    // The card's content height, which a limit on the card does not change, and its borders.
    const natural = card.scrollHeight + card.offsetHeight - card.clientHeight;
    const beside = sides.right + GAP + box.width <= innerWidth || sides.left - GAP - box.width >= 0;
    let transform = "";
    let maxHeight = "";
    if (!beside) {
      const below = innerHeight - EDGE - (row.bottom + GAP);
      const above = row.top - GAP - EDGE;
      const room = Math.max(below, above);
      const height = Math.min(natural, room);
      const top = below >= natural || below >= above ? row.bottom + GAP : row.top - GAP - height;
      // The trigger keeps it inside the document, which a page wider than the window outgrows: inside the window here.
      const left = Math.max(EDGE, Math.min(box.left, innerWidth - EDGE - box.width));
      transform = `translate(${Math.round(left - box.left)}px, ${Math.round(top - box.top)}px)`;
      if (height < natural) maxHeight = `${Math.floor(height)}px`;
    }
    if (card.style.transform !== transform) card.style.transform = transform;
    if (card.style.maxHeight !== maxHeight) card.style.maxHeight = maxHeight;
  }
}

/**
 * Holds a menu's list and the submenus drawn inside it, and keeps the item that opened a submenu in sight
 * (`keepOpenerInSight`) each time the trigger places the submenu.
 */
function SubmenuRoom({ children }: { children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const root = ref.current;
    if (!root) return;
    let frame = 0;
    const check = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        keepOpenerInSight(root);
        // What was just written is not a change to react to.
        observer.takeRecords();
      });
    };
    const observer: MutationObserver = new MutationObserver(check);
    observer.observe(root, { attributes: true, attributeFilter: ["style", "class"], subtree: true, childList: true });
    return () => {
      observer.disconnect();
      cancelAnimationFrame(frame);
    };
  }, []);
  return (
    <div className="px-submenu-room" ref={ref}>
      {children}
    </div>
  );
}

/**
 * The items as the menu draws them: a submenu (an item with `children`) gets the drawn arrow and stays inside the window,
 * and choosing an item closes the menu, gives focus back to where the menu was opened and then runs the item, so a
 * dialog the item opens returns focus there when it closes.
 */
function drawn(menu: MenuProps, close: () => void): MenuProps {
  return {
    expandIcon: submenuArrow,
    builtinPlacements: submenuPlacements,
    // A submenu opens inside its menu (in the menu's landmark when it has one), so it is fixed to the window with it
    // instead of loose in the document's body, and its menu keeps the item that opened it in sight (`SubmenuRoom`).
    getPopupContainer: (node) => node.closest<HTMLElement>(".px-submenu-room") ?? document.body,
    ...menu,
    onClick: (info) => {
      // Chosen with Enter: the focus goes back to the menu's item during the key press, so the press must end here,
      // or it would also click that item (a cover's button opens its details).
      if ("key" in info.domEvent) info.domEvent.preventDefault();
      close();
      menu.onClick?.(info);
    },
  };
}

/**
 * The landmark a menu sits in, named like the button that opens it, since the menu is drawn in the document's body.
 * Each time the menu opens it takes the focus, so the arrow keys move through it at once: the popup's own focus would
 * land on this wrapper, which can't hold it.
 */
function MenuRegion({
  label,
  open,
  arrow,
  children,
}: {
  label: string;
  open: boolean;
  /** The keys that move through the items (arrows, Home, End) pressed on the button or the item before the menu took the focus: the menu then takes it on the item they end on. */
  arrow?: MutableRefObject<MenuMoveKey[] | null>;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (!open) return;
    const take = () => {
      const region = ref.current;
      const pending = arrow?.current;
      const items = pending ? [...(region?.querySelectorAll<HTMLElement>(ROOT_ITEMS) ?? [])] : [];
      const target = pending ? items[pendingItem(pending, items.length)] : region?.querySelector<HTMLElement>(".ant-dropdown-menu");
      if (!target) return;
      target.focus({ preventScroll: true });
      // A popup not yet in the page takes no focus, and the arrow waits for the next try.
      if (arrow && document.activeElement === target) arrow.current = null;
    };
    // At once, before the next key press when the popup is ready, and on the next frames while it is not (a menu opened
    // again right after it closed is hidden for a few frames), until the focus is in the menu. Done once it is, unless an
    // arrow still waits for an item: the dropdown focuses the list itself when the popup appears, which can come before
    // the arrow has moved the focus on. A try left waiting after that would take the focus back from an Escape that has
    // closed the menu meanwhile.
    const done = () => Boolean(ref.current?.contains(document.activeElement)) && !arrow?.current;
    let tries = 0;
    let frame = 0;
    const retry = () => {
      if (done()) return;
      take();
      if (!done() && ++tries < 12) frame = requestAnimationFrame(retry);
    };
    take();
    if (!done()) frame = requestAnimationFrame(retry);
    return () => {
      cancelAnimationFrame(frame);
      if (arrow) arrow.current = null;
    };
  }, [open, arrow]);
  return (
    <div role="region" aria-label={label} ref={ref}>
      <SubmenuRoom>{children}</SubmenuRoom>
    </div>
  );
}

/** The items of a menu's first level that can be chosen, a submenu's row and a choice of one (the chat's subject) among them. */
const ROOT_ITEMS = ["menuitem", "menuitemradio", "menuitemcheckbox"]
  .flatMap((role) => [
    `.ant-dropdown-menu-root > [role=${role}]:not([aria-disabled=true])`,
    `.ant-dropdown-menu-root > li > [role=${role}]:not([aria-disabled=true])`,
  ])
  .join(", ");

const FOCUSABLE = 'a[href], button:not([disabled]), select:not([disabled]), input:not([disabled]), [tabindex]:not([tabindex="-1"])';

/**
 * How an open menu ends, the way a desktop menu does: when the page scrolls under it (a scroll of anything that holds
 * `anchor`), and when the window is resized, unless `followsResize` says the menu is drawn from a button that the
 * dropdown re-aligns to. A menu is not closed because the page around it changed: a file finishing its read or a shelf
 * growing moves the item, and the student's hand is already on the menu. With `followsResize`, the menu also follows the
 * button when the layout shifts it (see `follow`). A page that gets shorter while it is scrolled to its end is moved back
 * by the browser, which sends a scroll; that is a layout shift too, and does not close the menu (see `clampedBy`).
 *
 * When the item leaves the page while its menu is open (the component unmounts with the menu in it), focus that was
 * inside the menu goes to the item's neighbour instead of to the page.
 * `anchor` reads the element the menu belongs to when it opens; `close` is called at most once per opening.
 */
export function useMenuLifetime(
  open: boolean,
  anchor: () => Element | null | undefined,
  close: () => void,
  followsResize = false,
): void {
  const latest = useRef({ anchor, close });
  latest.current = { anchor, close };
  // Where the item sat in its list, to find its neighbour if it is removed with the menu open, and the section around the
  // list, which stays when the list goes with its last item.
  const place = useRef<{ list: Element; index: number; home: Element | null } | null>(null);
  useEffect(() => {
    const element = open ? latest.current.anchor() : null;
    if (!element) {
      place.current = null;
      return;
    }
    const row = element.closest("li, section") ?? element;
    place.current = row.parentElement
      ? {
          list: row.parentElement,
          index: [...row.parentElement.children].indexOf(row),
          home: row.parentElement.closest("section, [role=region]"),
        }
      : null;
    let start = element.getBoundingClientRect();
    // Where each scroller around the item was at its last scroll, to tell a page that gave way from a student's scroll.
    const scrolledTo = new Map<Element, { top: number; left: number }>();
    for (const scroller of [document.scrollingElement, ...ancestorsOf(element)])
      if (scroller) scrolledTo.set(scroller, { top: scroller.scrollTop, left: scroller.scrollLeft });
    // A scroll event is delivered a frame after the scroll, so one caused by what happened before the menu opened (a
    // focus that scrolled its item into view) can arrive after it. Only a scroll that moved the item counts, and not one
    // the page made by itself: when the content under a scrolled page gets shorter (a file's read ending, a notice going
    // away), the browser moves the page back to its new end and the item moves with it. That is a layout shift, which
    // the menu outlives, so the item's place now is the place to scroll from, and `follow` brings the menu to it.
    const onScroll = (event: Event) => {
      const scroller = event.target === document ? document.scrollingElement : event.target;
      if (!(scroller instanceof Element) || !(event.target === document || scroller.contains(element))) return;
      const before = scrolledTo.get(scroller) ?? { top: 0, left: 0 };
      scrolledTo.set(scroller, { top: scroller.scrollTop, left: scroller.scrollLeft });
      const now = element.getBoundingClientRect();
      if (clampedBy(before, scroller)) start = now;
      else if (movedBy(start, now)) latest.current.close();
    };
    // `scroll` does not bubble, so one listener in the capture phase hears every scroller.
    document.addEventListener("scroll", onScroll, true);
    let following = false;
    const onResize = () => {
      if (!following && !followsResize) latest.current.close();
    };
    window.addEventListener("resize", onResize);
    // shortcut: the dropdown aligns itself to its button on a window resize only, so a layout shift is passed on to it as
    // one. Upgrade when antd's Dropdown exposes its trigger's `forceAlign`.
    let frame = 0;
    let last = start;
    const follow = () => {
      const now = element.getBoundingClientRect();
      if (Math.abs(now.left - last.left) > 1 || Math.abs(now.top - last.top) > 1) {
        last = now;
        following = true;
        window.dispatchEvent(new Event("resize"));
        following = false;
      }
      frame = requestAnimationFrame(follow);
    };
    if (followsResize) frame = requestAnimationFrame(follow);
    return () => {
      document.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", onResize);
      cancelAnimationFrame(frame);
    };
  }, [open, followsResize]);
  // Runs after the item and its menu left the page, when focus has already fallen back to the body.
  useEffect(
    () => () => {
      const there = place.current;
      if (!there || (document.activeElement && document.activeElement !== document.body)) return;
      // The list can go with its last item: the section around it is what is left.
      const next = there.list.isConnected
        ? there.list.children[Math.min(there.index, there.list.children.length - 1)]
        : undefined;
      const home = there.home?.isConnected ? there.home : null;
      (next?.querySelector<HTMLElement>(FOCUSABLE) ?? home?.querySelector<HTMLElement>(FOCUSABLE))?.focus();
    },
    [],
  );
}

/** `element`'s ancestors, nearest first. */
function ancestorsOf(element: Element): Element[] {
  const found: Element[] = [];
  for (let parent = element.parentElement; parent; parent = parent.parentElement) found.push(parent);
  return found;
}

/**
 * What a scroll that closes a menu does with the focus: a menu opened with the keyboard holds it, and it goes back to
 * `trigger` as it does on every other way a menu closes. It does not scroll to it, since the student has just scrolled
 * away. A menu opened with the pointer leaves the focus where the click put it.
 */
export function leaveMenuTo(trigger: HTMLElement | null | undefined): void {
  const active = document.activeElement;
  if (trigger?.isConnected && active instanceof Element && active.closest(".px-item-menu")) trigger.focus({ preventScroll: true });
}

/**
 * The item menus that are open now, by what their own code holds open: the dropdown keeps a closed menu in the page for
 * its leave animation, so the page cannot tell an open menu from one that is leaving.
 */
const openMenus = new Set<object>();

/** Notes that this menu is open while `open` is true, so that an Escape that comes meanwhile is the menu's. */
function useOpenMenu(open: boolean) {
  const key = useRef({});
  useLayoutEffect(() => {
    if (!open) return;
    const menu = key.current;
    openMenus.add(menu);
    return () => void openMenus.delete(menu);
  }, [open]);
}

/** The Escape key presses that came while an item menu was open, noted before anything else hears them. */
const escapesForMenu = new WeakSet<Event>();

// One listener for the whole page, added when this file loads, so it comes before any other capture listener on the
// document, and before the menu's own handling of the key can have closed it and redrawn the page.
document.addEventListener(
  "keydown",
  (event) => {
    if (event.key === "Escape" && openMenus.size > 0) escapesForMenu.add(event);
  },
  true,
);

/**
 * Whether an Escape belongs to an open item menu, which closes on it, rather than to the panel, popover or page around
 * it. A menu opened by a right-click or by Shift+F10 leaves the focus on the element it was opened from for a moment
 * (a menu without a landmark, such as the source panel's, longer), so the key reaches that element's own handler
 * first, and a handler that judged by the focus would close its panel together with the menu. Escape closes the
 * innermost thing only.
 */
export function menuTakesEscape(event: Event): boolean {
  return escapesForMenu.has(event);
}

/**
 * Opens an item's three-dots menu on a right-click, at the pointer, and on the context-menu key and Shift+F10, under the
 * focused element (the rules are in `lib/itemMenu.ts`). Spread `bind` on the item, put `popup` inside it, and hand the
 * same `menu` to the three-dots button (`MenuButton`, or the button's own Dropdown), so both open the same items. An
 * item with `children` opens a submenu: the right arrow opens it, the left arrow and Escape close it. `region` names the
 * menu's landmark as the button's does. `open` says whether the menu is open, for an item that keeps its hover look
 * meanwhile. A disabled menu leaves right-clicks alone.
 */
export function useItemMenu({
  menu,
  region,
  disabled = false,
  returnTo,
  reading = false,
}: {
  menu: MenuProps;
  region?: string;
  disabled?: boolean;
  /**
   * The item is text the student reads, such as an answer: selected text, links and formulas in it keep the system's
   * menu (`keepsReadingMenu`), so «Copia» still copies a selection.
   */
  reading?: boolean;
  /**
   * Where the focus goes when the menu closes while it holds the focus (or nothing has it) and no key opened it: a menu
   * opened by the pointer on a button that does not take the focus on a click, as on a Mac, would leave it nowhere.
   */
  returnTo?: () => HTMLElement | null;
}): { bind: ReturnType<typeof menuTrigger>; popup: ReactNode; open: boolean; dismiss: () => void } {
  const [at, setAt] = useState<MenuPoint | null>(null);
  // For a menu opened with the keyboard: where focus goes back to when it closes.
  const origin = useRef<HTMLElement | null>(null);
  // Whether the menu is open, kept with the events rather than the render, which may not have happened yet when the next
  // event of the same key press arrives.
  const shown = useRef(false);
  const close = (restoreFocus: boolean, scrollBack = true) => {
    shown.current = false;
    setAt(null);
    const active = document.activeElement;
    const lost = !active || active === document.body || active.closest(".px-item-menu");
    const back = origin.current ?? (lost ? (returnTo?.() ?? null) : null);
    origin.current = null;
    // A scroll closes the menu from under the student's hand: the focus goes back, but the page stays where they took it.
    if (restoreFocus && back?.isConnected) back.focus({ preventScroll: !scrollBack });
  };
  // The item the menu belongs to, read when it opens: the menu closes when the page scrolls under it or the window resizes.
  const item = useRef<Element | null>(null);
  // The keys that move through the items (arrows, Home, End) pressed on the item after the menu opened but before it
  // took the focus, as a quick Shift+F10 and down arrow do on a slow computer. The menu takes the focus on the item they
  // end on, as a menu button's does, and the page does not scroll, which would close the menu. Only a menu with a
  // region takes the focus itself.
  const arrow = useRef<MenuMoveKey[] | null>(null);
  // For an item of text the student reads: the selection when the pointer was last pressed on it, until a right-click
  // reads it.
  const pressedSelection = useRef<{ isCollapsed: boolean; toString(): string; containsNode(): boolean } | null>(null);
  const trigger = menuTrigger(
    (point, byKey, target) => {
      shown.current = true;
      origin.current = byKey && document.activeElement instanceof HTMLElement ? document.activeElement : null;
      item.current = target instanceof Element ? target : null;
      setAt(point);
    },
    !disabled,
    () => shown.current,
    reading
      ? (target, at) => {
          // A right-click reads the selection as it was when the pointer was pressed: on a Mac, Chromium selects the
          // word under the pointer before it sends `contextmenu`. A key reads it as it is.
          const before = pressedSelection.current;
          pressedSelection.current = null;
          if (keepsReadingMenu(target, at, before ?? window.getSelection())) return true;
          // The item's menu opens instead: the word that right-click selected goes, since nothing was selected.
          if (before) window.getSelection()?.removeAllRanges();
          return false;
        }
      : undefined,
  );
  const bind: typeof trigger = {
    ...trigger,
    onPointerDown(event) {
      // Only a press that can ask for a menu counts, as for `menuTrigger`'s own record of it.
      const plainClick = event.button === 0 && event.pointerType === "mouse" && !event.ctrlKey;
      pressedSelection.current = null;
      if (reading && !plainClick) {
        const selection = window.getSelection();
        const item = event.currentTarget instanceof Node ? event.currentTarget : null;
        const text = selection?.toString() ?? "";
        const holds = Boolean(selection && item && !selection.isCollapsed && selection.containsNode(item, true));
        pressedSelection.current = { isCollapsed: !holds, toString: () => (holds ? text : ""), containsNode: () => holds };
      }
      trigger.onPointerDown(event);
    },
    onKeyDown(event) {
      const early =
        region &&
        shown.current &&
        isMenuMoveKey(event.key) &&
        !(event.target instanceof Element && event.target.closest(".px-item-menu"));
      if (!early) return trigger.onKeyDown(event);
      event.preventDefault();
      arrow.current = [...(arrow.current ?? []), event.key as MenuMoveKey];
    },
  };
  useMenuLifetime(at !== null, () => item.current, () => close(true, false));
  useOpenMenu(at !== null);
  // An item that becomes disabled while its menu is open loses the menu, as a menu button's own dropdown does: it would
  // go on offering actions the item no longer takes. The focus is not left in the closing menu and never moves onto a
  // disabled button: it goes back to where it was before a key opened the menu when that can still take it, else to the
  // first control left in the item's row, else it stays where it is. A keyboard user so stays inside the item.
  useEffect(() => {
    if (!disabled || !shown.current) return;
    const active = document.activeElement;
    const inMenu = !active || active === document.body || active.closest(".px-item-menu") || active.matches(":disabled");
    const back = origin.current;
    close(false);
    if (!inMenu) return;
    const usable = (element: Element | null | undefined): element is HTMLElement =>
      element instanceof HTMLElement && element.isConnected && !element.matches(":disabled") && !element.closest("[inert]");
    const row = item.current?.closest("li, section, [role=region]") ?? item.current;
    const target = usable(back) ? back : row?.querySelector<HTMLElement>(FOCUSABLE);
    target?.focus({ preventScroll: true });
  }, [disabled]);
  // The anchor is fixed to the window, but a transformed ancestor (the flashcard stage's `perspective`) becomes the
  // containing block of a fixed element and moves it, so the menu is drawn in the document's body, where none can be.
  const popup: ReactNode = at
    ? createPortal(
        <Dropdown
          open
          autoFocus
          // The anchor is never clicked: the trigger only makes a click away close the menu.
          trigger={["click"]}
          rootClassName="px-item-menu"
          autoAdjustOverflow={FIT_IN_WINDOW}
          onOpenChange={(next) => {
            if (!next) close(true);
          }}
          popupRender={(list) =>
            region ? (
              <MenuRegion label={region} open arrow={arrow}>
                {list}
              </MenuRegion>
            ) : (
              <SubmenuRoom>{list}</SubmenuRoom>
            )
          }
          menu={drawn(menu, () => close(true))}
        >
          <span
            className="px-menu-anchor"
            style={{ left: at.x, top: at.y }}
            aria-hidden
          />
        </Dropdown>,
        document.body,
      )
    : null;
  // Closes the menu for another one that opens, leaving the focus where it is.
  return { bind, popup, open: at !== null, dismiss: () => close(false) };
}

/**
 * An element that has a menu: right-click and the menu keys open `menu` on it (see `useItemMenu`). For items built in a
 * function or inside a conditional, where a hook can't be called.
 */
export function MenuItemArea({
  as: Tag = "li",
  menu,
  region,
  disabled,
  children,
  ...rest
}: {
  as?: "li" | "div" | "article" | "header";
  menu: MenuProps;
  region?: string;
  disabled?: boolean;
  children: ReactNode;
} & Omit<HTMLAttributes<HTMLElement>, "onContextMenu" | "onKeyDown" | "onKeyUp" | "onPointerDown">) {
  const { bind, popup } = useItemMenu({ menu, region, disabled });
  return (
    <Tag {...rest} {...bind}>
      {children}
      {popup}
    </Tag>
  );
}

/**
 * The button that opens a menu below it: by default the three dots, or another `icon` such as the composer's plus; with
 * `children`, a button that shows them followed by
 * a chevron, such as a map switcher. `label` is its name for screen readers, which for a switcher says what it switches
 * and what is chosen now. The menu grows from the button, lines up with its right edge (or its
 * left with `align="start"`), and closes on Escape, a click away or a choice, giving focus back to the button. Hand it the
 * same `menu` as the item's right-click (`useItemMenu`). `onOpenChange` tells the item, which may keep its hover look.
 */
export function MenuButton({
  menu,
  label,
  region,
  disabled,
  align = "end",
  size = "md",
  icon = "ellipsis",
  className,
  children,
  onOpenChange,
  focusAfterChoice,
  rightClick = false,
}: {
  menu: MenuProps;
  label: string;
  /**
   * The button is the whole item, so a right-click on it opens the menu at the pointer, and the context-menu key and
   * Shift+F10 open it under the button, as for any item with a menu (`useItemMenu`). Leave it off where an item around
   * the button has the same menu, which then answers them.
   */
  rightClick?: boolean;
  /** The icon of a button without `children`. */
  icon?: IconName;
  region?: string;
  disabled?: boolean;
  align?: "start" | "end";
  size?: "sm" | "md";
  className?: string;
  children?: ReactNode;
  onOpenChange?: (open: boolean) => void;
  /** Where the focus goes after a choice, when not back to the button, such as the field the student was typing in. */
  focusAfterChoice?: () => void;
}) {
  const [open, setOpen] = useState(false);
  // Each opening draws the menu anew: a closed popup keeps its last render, so its region would not see it open again
  // and would not take the focus.
  const [openings, setOpenings] = useState(0);
  // The Dropdown hands its child a ref of its own, so the button is found by its id to give focus back.
  const id = useId();
  const report = useRef(onOpenChange);
  report.current = onOpenChange;
  useEffect(() => report.current?.(open), [open]);
  // A disabled button closes the menu it opened, as when the map starts building.
  useEffect(() => {
    if (disabled) setOpen(false);
  }, [disabled]);
  const close = (chose = false) => {
    setOpen(false);
    const back = () => (chose && focusAfterChoice ? focusAfterChoice() : document.getElementById(id)?.focus());
    back();
    // A menu closed by Escape before any item had the focus moves it to an item once more as it leaves; the button
    // takes it back a frame later when it is left in the closing menu or nowhere.
    requestAnimationFrame(() => {
      const active = document.activeElement;
      if (!active || active === document.body || active.closest(".px-item-menu")) back();
    });
  };
  // Escape pressed before an item has the focus closes the menu with the focus nowhere in it, so it is noted as it is
  // pressed, before the menu goes, and the focus still goes back to the button.
  const escaped = useRef(false);
  useEffect(() => {
    if (!open) return;
    escaped.current = false;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") escaped.current = true;
    };
    document.addEventListener("keydown", onKey, true);
    return () => document.removeEventListener("keydown", onKey, true);
  }, [open]);
  // The menu takes the focus as it opens. The keys that move through the items pressed on the button before it could are
  // kept for the menu, in order, so a quick Enter and down arrow still reach the first item, and three down arrows the
  // third.
  const arrow = useRef<MenuMoveKey[] | null>(null);
  // The menu closes when the page scrolls, and follows its button when the window is resized or the layout shifts it.
  useMenuLifetime(
    open,
    () => document.getElementById(id),
    () => {
      setOpen(false);
      leaveMenuTo(document.getElementById(id));
    },
    true,
  );
  const dots = children === undefined;
  const own = useItemMenu({
    menu,
    region: region ?? label,
    disabled: disabled || !rightClick,
    returnTo: () => document.getElementById(id),
  });
  useOpenMenu(open);
  // The button has two menus, the dropdown of its click and the one of its right-click and keys, which are the same
  // items: whichever opens last closes the other, however each was asked for.
  const was = useRef({ open: false, own: false });
  useLayoutEffect(() => {
    if (open && own.open) {
      if (was.current.own) own.dismiss();
      else setOpen(false);
    }
    was.current = { open, own: own.open };
  });
  return (
    <>
      <Dropdown
        open={open}
        autoFocus
        trigger={["click"]}
        placement={align === "start" ? "bottomLeft" : "bottomRight"}
        rootClassName="px-item-menu"
        autoAdjustOverflow={FIT_IN_WINDOW}
        disabled={disabled}
        onOpenChange={(next) => {
          if (next) {
            setOpenings((count) => count + 1);
            return setOpen(true);
          }
          // Escape, or a choice, leaves the focus in the menu as it closes, so it goes back to the button. A click away
          // or on the button leaves it where the click put it.
          const fromMenu = document.activeElement instanceof Element && document.activeElement.closest(".px-item-menu");
          if (fromMenu || escaped.current) close();
          else setOpen(false);
        }}
        popupRender={(list) => (
          <MenuRegion key={openings} label={region ?? label} open={open} arrow={arrow}>
            {list}
          </MenuRegion>
        )}
        menu={drawn(menu, () => close(true))}
      >
        <AntButton
          id={id}
          type={dots ? "text" : "default"}
          size={size === "sm" ? "small" : "middle"}
          className={[
            "px-btn",
            dots ? "px-btn-ghost px-iconbtn" : "px-btn-secondary px-menu-button",
            size === "sm" && "px-btn-sm",
            className,
          ]
            .filter(Boolean)
            .join(" ")}
          aria-label={label}
          aria-haspopup="menu"
          aria-expanded={open || own.open}
          {...(rightClick ? { onPointerDown: own.bind.onPointerDown, onKeyUp: own.bind.onKeyUp } : {})}
          onContextMenu={
            rightClick
              ? own.bind.onContextMenu
              : undefined
          }
          onKeyDown={(event) => {
            if (!open || !isMenuMoveKey(event.key)) return rightClick ? own.bind.onKeyDown(event) : undefined;
            event.preventDefault();
            arrow.current = [...(arrow.current ?? []), event.key];
          }}
          title={dots ? label : undefined}
          disabled={disabled}
          icon={dots ? <Icon name={icon} size={size === "sm" ? 16 : 18} /> : undefined}
        >
          {dots ? null : (
            <>
              <span className="px-menu-button-text">{children}</span>
              <Icon name="chevron-down" size={14} />
            </>
          )}
        </AntButton>
      </Dropdown>
      {own.popup}
    </>
  );
}
