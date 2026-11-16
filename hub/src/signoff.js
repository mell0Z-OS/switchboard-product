// Sign-offs: which work orders wait for the owner before they are delivered.
//
// The owner's own orders never wait. A manager's order waits when it is risky:
//
//   - pulling staff off the job, starting them over, or an all-staff memo
//   - instructions whose wording suggests something hard to undo or that
//     leaves the company: deleting, sending, spending, credentials, shipping
//
// The wording check is deliberately simple and errs towards asking. It reads
// the instruction's words only; it does not know what the staff member will
// actually do. The reason is shown to the owner on the sign-off.

const ACTION_REASONS = {
  stop: "pulls staff off the job",
  restart: "starts staff over",
  broadcast: "goes to all staff",
};

const WORD_REASONS = [
  [/\b(delet\w*|remov\w*|eras\w*|wip(e|es|ed|ing)|destroy\w*|drop(s|ped|ping)?)\b/i, "may delete something"],
  [/\b(send\w*|sent|e-?mail\w*|post(s|ed|ing)?|publish\w*|shar(e|es|ed|ing))\b/i, "may send something outside the company"],
  [/\b(pay\w*|paid|buy\w*|bought|purchas\w*|transfer\w*|refund\w*|invoic\w*|subscri\w*)\b/i, "may spend money"],
  [/\b(password\w*|credential\w*|token\w*|secret\w*|api.?key\w*|login\w*)\b/i, "touches passwords or keys"],
  [/\b(deploy\w*|releas\w*|push(es|ed|ing)?|merg(e|es|ed|ing)|install\w*|upgrad\w*)\b/i, "may ship or install a change"],
];

// A reason string when the order must wait for sign-off, otherwise null.
export function holdReason({ role, action, message }) {
  if (role === "owner") return null;
  if (ACTION_REASONS[action]) return ACTION_REASONS[action];
  if (action === "direct" && typeof message === "string") {
    for (const [pattern, reason] of WORD_REASONS) if (pattern.test(message)) return reason;
  }
  return null;
}
