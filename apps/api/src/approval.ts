// Slot for @chaperone/cards: an intervention is raised before an irreversible posting and the
// result is bound to a receipt. Today the only gate is the owner's explicit click in the local UI.
export interface PostingIntent { documentId: string; reviewVersion: bigint }
export interface ApprovalGate { approve(intent: PostingIntent): Promise<{ approved: boolean; receipt: string | null }> }
export const localConfirm: ApprovalGate = { approve: async () => ({ approved: true, receipt: null }) };
