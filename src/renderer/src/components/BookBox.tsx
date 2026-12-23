import { TriangleAlert } from "lucide-react";
import type { ReactNode } from "react";
import "./BookBox.css";

/** The first line of a book's box: its name, number and title, after an icon when the box warns of a typical mistake. */
export function BoxHead({ className, children }: { className?: string; children?: ReactNode }) {
  return (
    <p className={className}>
      {className?.includes("is-warning") ? <TriangleAlert className="px-box-icon" size={16} strokeWidth={1.75} aria-hidden /> : null}
      {children}
    </p>
  );
}
