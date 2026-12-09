import * as m from "@shared/i18n/messages.generated";
import { Button } from "../design";
import { NoticeStrip } from "./NoticeStrip";
import { useShellStore } from "./store";

/**
 * What taking a card back last said (docs/card-threads.md, "Taking back a
 * card"): the card is back and what went with it, or the plain reason it
 * could not come back. One line in the quiet strip under the input, which
 * the captain can dismiss; a press of Ctrl+Z again replaces it.
 */
export function CardUndoNotice({ width }: { width: string }) {
  const notice = useShellStore((s) => s.cardUndoNotice);
  const dismiss = useShellStore((s) => s.dismissCardUndo);
  if (notice === null) return null;
  return (
    <NoticeStrip width={width} data-card-undo-notice="" role="status">
      <span style={{ color: "var(--fg-1)", lineHeight: "18px", flex: 1 }}>{notice}</span>
      <Button variant="ghost" size="sm" onClick={dismiss}>
        {m.cardUndoDismiss()}
      </Button>
    </NoticeStrip>
  );
}
