import type { Metadata } from "next";
import { requireUser, installedModules, auth } from "@/lib/one";
import { OnboardingForm } from "./OnboardingForm";
import { CheckEmail } from "./CheckEmail";

export const metadata: Metadata = { title: "Create a workspace" };

export default async function Onboarding() {
  const user = await requireUser("/onboarding");
  const state = await auth.verificationState(user.id);
  if (state && !state.verified) {
    return (
      <>
        <h1 className="font-display text-2xl font-medium text-fg">Check your email</h1>
        <p className="mt-1 text-muted">
          We sent a link to <span className="font-medium text-fg break-all">{state.email}</span>. Open it to confirm your email,
          then you can create your workspace. The link expires in 24 hours.
        </p>
        <CheckEmail email={state.email} />
      </>
    );
  }
  const mods = installedModules().map((m) => ({ id: m.id, name: m.name, description: m.description, icon: m.icon }));
  return (
    <>
      <h1 className="font-display text-2xl font-medium text-fg">Create a workspace</h1>
      <p className="mt-1 text-muted">Hi {user.name.split(" ")[0]}. Name your business and pick the apps you want. You can change this any time.</p>
      <OnboardingForm modules={mods} />
    </>
  );
}
