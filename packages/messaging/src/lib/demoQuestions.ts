/** Demo #projects script for contract 1.3.0 (used by server/seed.ts; replayed in test/replies.test.ts). Pure data. */
/**
 * Contract 1.3.0 demo for Home + Business health: four weeks of questions between two people in #projects, in time
 * order (so the channel reads naturally). Real loops, each visible in the health view: answered questions
 * (work done), nudges before an answer (repeats), one never answered (lost), one answered a week late (lost, then
 * revived), one waiting 3 days (stalled), one waiting 5 hours (Home attention for the owner). No owner changes:
 * chat questions are not reassigned, so none are invented.
 * Steps: days ago, author (o owner / m member), text (<@T> = the other person), key = thread root name, in = posted in that thread.
 * Questions asked inside a thread wait for a reply there, so the people's other posts do not answer them.
 */
export type Step = { d: number; by: "o" | "m"; text: string; key?: string; in?: string };
export const QUESTIONS: Step[] = [
  { d: 27.9, by: "o", text: "<@T> can you send the Brightline proposal draft today?" },
  { d: 27.8, by: "m", text: "Sent it to your inbox." },
  { d: 26.5, by: "m", text: "<@T> OK to offer 10% off for a two-year term?" },
  { d: 26.48, by: "o", text: "Yes, for two years only." },
  { d: 24.6, by: "o", text: "<@T> who owns the Harbor onboarding?", key: "harbor" },
  { d: 24.45, by: "o", text: "<@T> bumping this, Harbor asked again this morning.", in: "harbor" },
  { d: 24.4, by: "m", text: "I do. Kickoff is booked for Tuesday.", in: "harbor" },
  { d: 21.3, by: "m", text: "New rate card is in the shared folder.", key: "rates" },
  { d: 21.2, by: "m", text: "<@T> can you approve it before Friday?", in: "rates" },
  { d: 20.5, by: "o", text: "<@T> status on the Acme kickoff deck?", key: "acme" },
  { d: 20.45, by: "m", text: "Final draft is in the folder, slides 4-6 still need numbers.", in: "acme" },
  { d: 17.3, by: "m", text: "<@T> do we still need a paper contract for Delta?" },
  { d: 17.1, by: "o", text: "No, e-signature is fine." },
  { d: 9.6, by: "o", text: "Planning the December schedule.", key: "holiday" },
  { d: 9.5, by: "o", text: "<@T> please confirm which days you're off in December.", in: "holiday" },
  { d: 8.8, by: "o", text: "<@T> reminder on your December days.", in: "holiday" },
  { d: 13.0, by: "o", text: "Sorry, I missed this. Rate card approved.", in: "rates" },
  { d: 8.0, by: "o", text: "<@T> still need your December days, I'll guess otherwise.", in: "holiday" },
  { d: 10.2, by: "m", text: "<@T> can you review the Northwind case study before it goes out?" },
  { d: 9.3, by: "o", text: "Reviewed, two small edits in the doc." },
  { d: 8.1, by: "o", text: "<@T> could you send the signed SOW to finance?" },
  { d: 8.08, by: "m", text: "Done." },
  { d: 6.4, by: "m", text: "<@T> the Lumen invoice bounced. Which email should I use?", key: "lumen" },
  { d: 6.3, by: "m", text: "<@T> any idea on the Lumen email?", in: "lumen" },
  { d: 6.2, by: "o", text: "Use billing@ instead of the old one.", in: "lumen" },
  { d: 5.1, by: "o", text: "<@T> can you take Friday's demo?" },
  { d: 5.0, by: "m", text: "Yes, I'll take it." },
  { d: 3.2, by: "m", text: "Design tool licenses renew on the 1st.", key: "licenses" },
  { d: 3.1, by: "m", text: "<@T> are we renewing them this year?", in: "licenses" },
  { d: 2.2, by: "o", text: "<@T> can you draft the agenda for Monday's planning?" },
  { d: 2.1, by: "m", text: "Draft agenda is up." },
  { d: 0.21, by: "m", text: "<@T> quick check: is the travel budget for the Acme visit approved?" },
];

