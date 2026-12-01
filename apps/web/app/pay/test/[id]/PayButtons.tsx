"use client";
import { useActionState } from "react";
import { Button } from "@one/ui";
import { settleTestPaymentAction } from "./actions";

export function PayButtons({ id }: { id: string }) {
  const [state, run, pending] = useActionState(settleTestPaymentAction.bind(null, id), undefined);
  return (
    <form action={run} className="space-y-3">
      {state?.error ? <p role="alert" className="text-danger">{state.error}</p> : null}
      <div className="flex flex-col gap-2 sm:flex-row">
        <Button type="submit" name="outcome" value="succeeded" loading={pending} className="w-full sm:w-auto">Pay now (test)</Button>
        <Button type="submit" name="outcome" value="failed" variant="secondary" disabled={pending} className="w-full sm:w-auto">Simulate a declined card</Button>
      </div>
    </form>
  );
}
