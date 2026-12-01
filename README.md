# Caboo — multiplayer card game

Play Caboo with friends on phone or computer by sharing a 5-letter room code.

## Run locally
1. Install Node.js 18+ from https://nodejs.org
2. In this folder:
   ```
   npm install
   npm start
   ```
3. Open http://localhost:3000 (friends on the same Wi-Fi can use http://YOUR-PC-IP:3000)

## Deploy free on Render
1. Push this folder to a GitHub repo.
2. On render.com → New → Web Service → pick the repo.
3. Build command: `npm install` · Start command: `npm start` · Instance: Free.
4. Share the URL — players create/join rooms from the home page.

## Computer players
- "🤖 Play vs computer" on the home page makes a room with one computer player; the host can add more (up to 6 players total) or remove them in the lobby.
- Computers play by the same rules through the same actions as people, and only know cards they've actually seen.

## Leaving and rejoining
- A player who exits or loses connection keeps their seat (shown as "away"); their turns are skipped.
- To rejoin a game in progress, join with the room code and the same name (any device).

## House rules implemented
- Deck draws stay face down: replace one of your cards unseen, or flip it and discard it. Taking the visible top discard means swapping it in.
- Powers trigger whenever a 7–K is discarded on your turn, whether it's the flipped drawn card or a card swapped out of your hand
- Values: A=1, 2–10 face value, J/Q/black K=10, red K=−1, Joker=−2
- 7/8 peek own · 9/10 spy opponent · J blind swap · Q swap and see the card you receive · K (any colour) look at one of yours + one opponent's, then choose to swap
- Starting discard is face down during the peek; it flips for everyone when all are ready
- One snap per discard: first to hit Snap owns it (no cancel), must snap ≥1 matching card (yours or an opponent's), may snap more, then Done; play pauses meanwhile (15 s limit)
- Snap an opponent's card → give them one of yours; wrong snap = penalty card and the snap ends
- Out of cards (e.g. by snapping) → you win the round on the spot
- The deck never runs out: a fresh shuffled deck is added when it's empty
- Power or snap, not both: use a card's power → you can't snap that card; snap while your power is pending → power lost
- Caboo: not in the first round of turns; called after playing your turn, while others are playing; everyone else finishes one last turn and the round ends when play returns to the caller
- Caboo caller: 0 if lowest (ties count), else total +10; caller's hand is locked
- Exactly 100 → 50; game ends when someone passes 100
