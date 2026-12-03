# Milestone 14: the server runs the round

Built while you were away, on the local branch `milestone-14`. Nothing was pushed, so the
live site is unchanged.

## What it does

1. In the lobby the **host** (the player who made the room) gets a **Start game** button.
   It turns on once 2 or more players are in the room.
2. The **server** shuffles and deals. Each player is sent **only their own 9 cards**, and
   everyone else's cards show face down.
3. You arrange your cards and press **Confirm**. Your groups go to the server, which checks
   them again (right cards, legal order). Opponents' names show *arranging...* or *ready*.
4. Once everyone has confirmed, the server works out the winner and sends **everyone's groups
   to everyone**. The reveal plays show 1, 2, 3, like the offline game.
5. The host presses **Next round** to deal again. If a player leaves mid-round, the round
   carries on without them. If only one player is left, it is stopped.

Coins online, bots in empty seats and rejoining after a disconnect are milestone 15.

Also changed: the **Auto-arrange button is gone** from the offline table, as you asked.

## Ideas behind it

- **Authoritative server ("the referee")**: the browser could be changed by a cheater, so it
  decides nothing. The server deals, keeps hands secret and decides results.
- **Never trust the network**: `readGroups` in `src/game/round.ts` checks that the cards a
  player sends are exactly the 9 they were dealt. Sending someone else's cards, or the same
  card twice, is refused.
- **Hidden information**: each player receives a different `dealt` message. If the server sent
  every hand to every browser, anyone could read them in the browser's developer tools.
- **Handing a connection between scenes**: the lobby passes its open WebSocket to the new
  `OnlineGameScene` instead of closing it.

## Files

- `src/net/protocol.ts`: new messages `start`, `arrange`, `dealt`, `arranged`, `reveal`, `cancelled`.
- `server/rooms.ts`: a room now holds the round being played.
- `src/game/round.ts`: `readGroups` (check cards sent over the network).
- `src/game/deck.ts`, `hand.ts`, `round.ts`: imports end in `.ts` so Node (the server) can load them.
- `src/scenes/OnlineGameScene.ts` (new): the online table.
- `src/scenes/LobbyScene.ts`: Start button; switches to the table when cards arrive.
- `src/scenes/GameScene.ts`: Auto-arrange removed.
- `tests/onlineRound.test.ts` (new): 9 tests.

## Try it

Run each command in its own terminal:

    npm run server
    npm run dev

Open http://localhost:5173 in **two browser windows** side by side. Windows work better than
tabs, because a hidden tab pauses its animations. In one window choose Play online, then
Create a room. In the other, choose Play online and join with the code. Then press Start game.

## Check your understanding

1. Why does the server check the groups again when the browser already checked them?
2. What could a player find out if the server sent the `reveal` message before everyone had
   confirmed?
3. `OnlineGameScene.startRound` calls `this.time.removeAllEvents()`. What went wrong
   without it when the host dealt the next round quickly?
