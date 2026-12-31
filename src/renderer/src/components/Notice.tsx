import { Button } from "antd";
import { CircleX, Info, TriangleAlert, X } from "lucide-react";
import { useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Logo } from "./Logo";
import "./Notice.css";

const tones = {
  info: { icon: Info, className: "is-info" },
  warning: { icon: TriangleAlert, className: "is-warning" },
  danger: { icon: CircleX, className: "is-danger" },
} as const;

export function Notice({
  tone,
  children,
  action,
  secondary,
  details,
  onClose,
  title,
  titleLevel = 2,
  working = false,
}: {
  tone: keyof typeof tones;
  children: ReactNode;
  /** The notice's one action; `disabled` while what it starts can't start yet. */
  action?: { label: string; onClick: () => void; disabled?: boolean };
  /** A second, quieter choice beside the main action, such as going on without it or dismissing the notice. */
  secondary?: { label: string; onClick: () => void; disabled?: boolean };
  details?: string;
  /** Puts a close control at the end of the notice, for one that stays on the page until the student dismisses it. */
  onClose?: () => void;
  /** A short heading above the sentence, for a message that stands for the whole page. */
  title?: ReactNode;
  /** The heading level of `title`; 1 when the message is the whole page. */
  titleLevel?: 1 | 2;
  /** Something is under way while the notice shows: the working mark takes the place of the icon. */
  working?: boolean;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const Icon = tones[tone].icon;
  const Heading = `h${titleLevel}` as const;
  return (
    <div
      className={["px-notice", tones[tone].className].join(" ")}
      role={tone === "danger" ? "alert" : "status"}
    >
      <span className="px-notice-line">
        {working ? <Logo size={18} working decorative /> : <Icon size={16} strokeWidth={1.75} aria-hidden />}
      </span>
      <div className="px-notice-body">
        {title ? <Heading className="px-notice-title">{title}</Heading> : null}
        <p className="px-notice-text">{children}</p>
        {details ? (
          <button
            type="button"
            className="px-notice-details-toggle"
            aria-expanded={open}
            onClick={() => setOpen((v) => !v)}
          >
            {t("components.notice.details")}
          </button>
        ) : null}
        {details && open ? (
          <pre
            className="px-notice-details code"
            tabIndex={0}
            aria-label={t("components.notice.details")}
          >
            {details}
          </pre>
        ) : null}
      </div>
      {action || secondary || onClose ? (
        <span className="px-notice-line px-notice-actions">
          {action ? (
            <Button type="text" size="small" disabled={action.disabled} onClick={action.onClick}>
              {action.label}
            </Button>
          ) : null}
          {secondary ? (
            <Button type="text" size="small" disabled={secondary.disabled} onClick={secondary.onClick}>
              {secondary.label}
            </Button>
          ) : null}
          {onClose ? (
            <Button
              type="text"
              size="small"
              shape="circle"
              icon={<X size={14} aria-hidden />}
              aria-label={t("components.notice.close")}
              onClick={onClose}
            />
          ) : null}
        </span>
      ) : null}
    </div>
  );
}
