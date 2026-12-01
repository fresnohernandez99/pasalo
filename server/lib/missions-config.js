// What missions are worth and what their points buy. This file is the one
// place where those numbers are set: every app asks for them
// (GET /api/v1/missions-config) and nobody can change them from a device.
//
// - `typeRewards`: points for completing a mission of each type. The ids are
//   the apps' mission types (app/ui/js/features/missions/model.js); a type
//   missing here is worth what `other` is.
// - `avatarPrices`: the price in points of each profile picture, by its
//   number (0 to 19; see app/ui/js/lib/avatars.js). The first three are
//   free, so that everyone can have one.
//
// - `gameWin`: points for winning a game against someone, for the first
//   `gameWinsPerDay` wins of a day (so that playing does not replace doing
//   missions).
// - `maxBet`: the most points two people can bet on a game.
//
// Raise `v` with every change: the apps keep the last answer they got.

export const MISSIONS_CONFIG = {
  v: 3,
  typeRewards: {
    groceries: 20,
    pharmacy: 15,
    parcel: 15,
    delivery: 20,
    food: 10,
    bank: 15,
    fuel: 10,
    paperwork: 30,
    repair: 25,
    person: 20,
    bills: 25,
    other: 10,
  },
  gameWin: 5,
  gameWinsPerDay: 5,
  maxBet: 100,
  avatarPrices: [0, 0, 0, 40, 50, 60, 70, 80, 100, 120, 140, 160, 180, 200, 250, 300, 350, 400, 500, 600],
};
