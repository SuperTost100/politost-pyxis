import { Button as AntButton } from "antd";
import type { MouseEvent, ReactNode } from "react";
import { Icon, type IconName } from "./Icon";
import "./Button.css";

/** `danger` is the soft red of a menu or a row; `danger-solid` is only the confirming button of a dialog that destroys. */
type Variant = "primary" | "secondary" | "ghost" | "danger" | "danger-solid";
type Size = "sm" | "md" | "lg";

export function Button({
  "aria-label": ariaLabel,
  variant = "primary",
  size = "md",
  icon,
  iconEnd,
  block,
  className,
  children,
  disabled,
  expanded,
  hasPopup,
  controls,
  pressed,
  describedBy,
  keepFocus,
  keyShortcuts,
  title,
  focusKey,
  onClick,
  type = "button",
}: {
  "aria-label"?: string;
  variant?: Variant;
  size?: Size;
  icon?: IconName;
  /** An icon after the label, such as the chevron of Avanti. */
  iconEnd?: IconName;
  block?: boolean;
  className?: string;
  children?: ReactNode;
  disabled?: boolean;
  /** For a button that opens a panel: whether the panel it opened is open now. */
  expanded?: boolean;
  /** For a button that opens a menu or a popover: what it opens (`aria-haspopup`). */
  hasPopup?: "menu" | "dialog";
  /** The element the button opens, while it is open (`aria-controls`). */
  controls?: string;
  /** For a button that toggles a state, such as "Segna per dopo": whether it is on. */
  pressed?: boolean;
  /** The line that says why it cannot be used, `ButtonReason`'s id (`aria-describedby`). */
  describedBy?: string;
  /** A click leaves focus where it was, for buttons that act on the field being typed in. */
  keepFocus?: boolean;
  /** The key that presses it, for assistive technology (`aria-keyshortcuts`). */
  keyShortcuts?: string;
  title?: string;
  /** For a button that opens a page: how the focus finds it again when the student comes back (`data-focus-key`). */
  focusKey?: string;
  onClick?: (event: MouseEvent<HTMLElement>) => void;
  type?: "button" | "submit" | "reset";
}) {
  const antType =
    variant === "primary" || variant === "danger-solid"
      ? "primary"
      : variant === "ghost"
        ? "text"
        : "default";
  const antSize = size === "sm" ? "small" : size === "lg" ? "large" : "middle";
  return (
    <AntButton
      aria-label={ariaLabel}
      aria-expanded={expanded}
      aria-haspopup={hasPopup}
      aria-controls={controls}
      aria-pressed={pressed}
      aria-describedby={describedBy}
      aria-keyshortcuts={keyShortcuts}
      title={title}
      data-focus-key={focusKey}
      htmlType={type}
      type={antType}
      danger={variant === "danger" || variant === "danger-solid"}
      size={antSize}
      block={block}
      disabled={disabled}
      onClick={onClick}
      onMouseDown={keepFocus ? (event) => event.preventDefault() : undefined}
      className={[
        "px-btn",
        `px-btn-${variant}`,
        size !== "md" && `px-btn-${size}`,
        block && "px-btn-block",
        className,
      ]
        .filter(Boolean)
        .join(" ")}
      icon={
        icon ? <Icon name={icon} size={size === "sm" ? 14 : 16} /> : undefined
      }
    >
      {children}
      {iconEnd ? <Icon name={iconEnd} size={size === "sm" ? 14 : 16} /> : null}
    </AntButton>
  );
}
