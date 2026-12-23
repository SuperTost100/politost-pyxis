import type { ReactNode } from "react";
import { Icon } from "./Icon";
import { Logo } from "./Logo";
import "./Button.css";

/**
 * Why the button beside it cannot be used yet (docs/design-system/controls.md, "States"): one line that says what is
 * missing. With `working` Pyxis is what the student waits for, so the line has the working mark and is read out as it
 * changes. `id` is for the button's `describedBy`.
 */
export function ButtonReason({
  id,
  working = false,
  className,
  children,
}: {
  id?: string;
  working?: boolean;
  className?: string;
  children: ReactNode;
}) {
  return (
    <p id={id} className={className ? `px-btn-why ${className}` : "px-btn-why"} role={working ? "status" : undefined}>
      {working ? <Logo working decorative size={16} /> : <Icon name="info" size={16} />}
      <span>{children}</span>
    </p>
  );
}
