import { Button, NotFoundState } from "@one/ui";

/** Unknown page or record inside a workspace (deleted item, old link, mistyped address). */
// Daylight State-Not-found via the shared NotFoundState (centred card, 64 px icon circle, display <h1>, primary "Go to Home").
export default function WorkspaceNotFound() {
  return (
    <NotFoundState
      title="We couldn't find that page"
      description="It may have been deleted or moved, or the link is incomplete. Use search or go back to Home."
      action={<Button href="/" icon="home">Go to Home</Button>}
    />
  );
}
