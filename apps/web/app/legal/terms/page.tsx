import type { Metadata } from "next";
import { LegalDocument } from "../legal";

// Read at request time: the operator's settings (ONE_TERMS_URL, ONE_LEGAL_DIR) can change without a rebuild.
export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Terms of Service", description: "The terms for using this One server." };

export default function Terms() {
  return <LegalDocument doc="terms" />;
}
