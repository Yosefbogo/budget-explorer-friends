import { useState } from "react";

type Props = {
  label: string;
  children: React.ReactNode;
  shown?: boolean;
  onToggle?: () => void;
};

export function PrivateAmount({ label, children, shown, onToggle }: Props) {
  const [local, setLocal] = useState(false);
  const visible = shown ?? local;
  return <button type="button" aria-pressed={visible}
    aria-label={visible ? label + ": " + children + ". Tap to hide" : "Reveal " + label}
    onClick={onToggle ?? (() => setLocal(!local))}
    style={{ minHeight: 44, minWidth: 44, border: 0, padding: "0 2px", background: "transparent",
      color: "inherit", font: "inherit", letterSpacing: "inherit", cursor: "pointer" }}>
    {visible ? children : <span aria-hidden="true" style={{ filter: "blur(3px)", userSelect: "none" }}>••••••</span>}
  </button>;
}
