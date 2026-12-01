import type { Metadata } from "next";
import { LegalDocument } from "../legal";

// Read at request time: the operator's settings (ONE_PRIVACY_URL, ONE_LEGAL_DIR) can change without a rebuild.
export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Privacy policy", description: "How this One server handles your information." };

export default function Privacy() {
  return <LegalDocument doc="privacy" />;
}
