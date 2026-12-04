// All tunable game numbers live here, so changing a rule is a one-line edit.
export const SETTINGS = {
  ante: 10,
  startingBalance: 500,
  cardsPerPlayer: 9,
  groupSize: 3,
  minBots: 1,
  maxBots: 4,
  arrangeSeconds: 60, // time to arrange your cards before they are played as they are
} as const;
