// Names of the actors in the isolation matrix. sa = super admin; adminA, ctlA, userA1, userA2 belong to company A;
// adminB and userB belong to company B.
export const ACTORS_NAMES = ['sa', 'adminA', 'ctlA', 'userA1', 'userA2', 'adminB', 'userB'] as const;
export type ActorName = (typeof ACTORS_NAMES)[number];
