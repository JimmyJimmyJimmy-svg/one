"use client";
import { useTransition } from "react";
import { useRouter } from "next/navigation";
import { Button, toast } from "@one/ui";
import { toggleModuleAction } from "@/app/actions";

/** Shown on a link into a turned-off app (admins only): turn it on in place and open the page that was asked for. */
export function TurnOnApp({ slug, moduleId, name }: { slug: string; moduleId: string; name: string }) {
  const [pending, start] = useTransition();
  const router = useRouter();
  return (
    <Button
      icon="circle-check"
      disabled={pending}
      onClick={() =>
        start(async () => {
          const r = await toggleModuleAction(slug, moduleId, true);
          if (r?.error) toast(r.error, { tone: "danger" });
          else { toast(`${name} turned on.`, { tone: "success" }); router.refresh(); }
        })
      }
    >
      {pending ? "Turning on…" : `Turn on ${name}`}
    </Button>
  );
}
