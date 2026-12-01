"use client";
/** Small client pieces for the people area (no function props cross the server boundary). */
import { useState } from "react";
import { Checkbox, Field, Input } from "@one/ui";
import { requestedDays } from "../../domain/people.ts";

/** First/last day + half-day boxes, with a live count of working days (same rule the server uses). */
export function TimeOffDates({ defaultStart }: { defaultStart: string }) {
  const [start, setStart] = useState(defaultStart);
  const [end, setEnd] = useState(defaultStart);
  const [halfStart, setHalfStart] = useState(false);
  const [halfEnd, setHalfEnd] = useState(false);
  const valid = /^\d{4}-\d{2}-\d{2}$/.test(start) && /^\d{4}-\d{2}-\d{2}$/.test(end || start) && (end || start) >= start;
  const days = valid ? requestedDays({ startDate: start, endDate: end || start, halfDayStart: halfStart, halfDayEnd: halfEnd }) : null;
  return (
    <div className="flex flex-col gap-3">
      <div className="grid grid-cols-1 gap-4 @sm/main:grid-cols-2">
        <Field label="First day" htmlFor="to-start">
          <Input
            name="startDate"
            type="date"
            required
            className="h-10"
            value={start}
            onChange={(e) => {
              setStart(e.target.value);
              if (!end || end < e.target.value) setEnd(e.target.value);
            }}
          />
        </Field>
        <Field label="Last day" htmlFor="to-end">
          <Input name="endDate" type="date" className="h-10" value={end} min={start} onChange={(e) => setEnd(e.target.value)} />
        </Field>
      </div>
      <div className="flex flex-wrap gap-x-6 gap-y-2 text-sm">
        <Checkbox name="halfDayStart" checked={halfStart} onChange={(e) => setHalfStart(e.target.checked)} label="Half day at the start" className="min-h-10" />
        {end && end !== start ? (
          <Checkbox name="halfDayEnd" checked={halfEnd} onChange={(e) => setHalfEnd(e.target.checked)} label="Half day at the end" className="min-h-10" />
        ) : null}
      </div>
      <p className="text-sm text-muted" aria-live="polite">
        {days === null ? "Pick your dates." : days === 0 ? "Those dates have no working days." : `${days} working day${days === 1 ? "" : "s"}`}
      </p>
    </div>
  );
}
