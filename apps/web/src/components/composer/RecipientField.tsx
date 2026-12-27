import { useEffect, useState } from "react";
import { api } from "../../lib/api";
import type { RecipientSuggestion } from "@mailvault/shared";
import { t } from "../../lib/i18n";

/**
 * One recipient line, completed from this mailbox's own correspondence.
 *
 * Only the fragment being typed is matched, and only the tail of the field is replaced on
 * pick, so completing "cus" never rewrites the addresses already committed before it. The
 * list is a real combobox because Enter here means "accept the suggestion", not "send" — a
 * mailbox must not fire off a message because somebody finished an address.
 */
export function RecipientField({
  id,
  label,
  hint,
  value,
  onPick,
  inputRef,
  mode = "owner",
}: {
  /** Stable because it is what the label points at: derived from a translated string, two
   *  Vietnamese labels could collapse to the same id and unlatch both fields. */
  id: string;
  label: string;
  hint: string;
  value: string;
  onPick: (next: string) => void;
  inputRef?: React.RefObject<HTMLInputElement>;
  mode?: "owner" | "byoc";
}) {
  const [items, setItems] = useState<RecipientSuggestion[]>([]);
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  // Everything after the last separator is the token worth completing.
  const tailStart =
    Math.max(value.lastIndexOf(","), value.lastIndexOf(";"), value.lastIndexOf("\n")) + 1;
  const tail = value.slice(tailStart);
  const token = tail.trim();

  useEffect(() => {
    if (token.length < 2) {
      setItems([]);
      setOpen(false);
      return;
    }
    let stale = false;
    const timer = setTimeout(() => {
      const fetchList =
        mode === "byoc"
          ? api.byocCorrespondents(token, 12).then((r) =>
              r.items.map(
                (c): RecipientSuggestion => ({
                  address: c.address,
                  name: c.name,
                  lastSeen: c.lastSeen,
                  outgoing: c.outgoing,
                }),
              ),
            )
          : api.recipients(token).then((r) => r.items);
      fetchList
        .then((nextItems) => {
          if (stale) return;
          setItems(nextItems);
          setActive(0);
          setOpen(nextItems.length > 0);
        })
        .catch(() => {
          if (stale) return;
          setItems([]);
          setOpen(false);
        });
    }, 200);
    return () => {
      stale = true;
      clearTimeout(timer);
    };
  }, [mode, token]);

  function complete(suggestion: RecipientSuggestion) {
    onPick(`${value.slice(0, tailStart)}${suggestion.address}, `);
    setOpen(false);
  }

  function onKeyDown(e: React.KeyboardEvent<HTMLInputElement>) {
    if (!open || items.length === 0) return;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      setActive((i) => (i + (e.key === "ArrowDown" ? 1 : items.length - 1)) % items.length);
      return;
    }
    if (e.key === "Enter" || e.key === "Tab" || e.key === ",") {
      e.preventDefault();
      complete(items[active] ?? items[0]!);
      return;
    }
    if (e.key === "Escape") {
      // Stops before the modal's own Escape handler, so the first Escape closes the list and
      // the second one leaves the composer.
      e.preventDefault();
      e.stopPropagation();
      setOpen(false);
    }
  }

  return (
    <div className="field recipient-field">
      <label htmlFor={id}>{label}</label>
      <input
        ref={inputRef}
        id={id}
        value={value}
        onChange={(e) => {
          onPick(e.target.value);
          setOpen(false);
        }}
        onKeyDown={onKeyDown}
        onBlur={() => setTimeout(() => setOpen(false), 120)}
        placeholder={hint}
        autoComplete="off"
        role="combobox"
        aria-expanded={open}
        aria-controls={`${id}-list`}
        aria-autocomplete="list"
        aria-activedescendant={open && items[active] ? `${id}-opt-${active}` : undefined}
      />
      {/* The input names this list through aria-controls; giving the list the same accessible
          name as the field would make the field itself ambiguous to locate. */}
      {open ? (
        <ul className="recip-list" id={`${id}-list`} role="listbox">
          {items.map((it, i) => (
            <li
              key={it.address}
              id={`${id}-opt-${i}`}
              role="option"
              aria-selected={i === active}
              className={i === active ? "is-active" : ""}
              onMouseDown={(e) => {
                // mousedown, not click: the input's blur would otherwise close the list first.
                e.preventDefault();
                complete(it);
              }}
            >
              <span className="recip-name">{it.name ?? it.address}</span>
              {it.name && it.name !== it.address ? (
                <span className="recip-addr faint">{it.address}</span>
              ) : null}
              {it.outgoing ? (
                <span className="recip-tag faint">{t("composer.youWrote")}</span>
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}
