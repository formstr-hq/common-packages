# 0004: Team boards

**Decided:** 25 Dec 2026

A private board has one author, so 0.2.0's admins could not change its key. When an admin removed someone, that
person could still read every new card. Removing someone as the owner re-signed every card and comment, and
stopping part-way lost the board.

## Decision

A team board is the creator's board event, which never changes, plus kind `2307` events: signed changes to its
people, keys, title and columns. `foldTeam` replays them, and everyone gets the same answer.

- **One event per change, never replaced.** Relays can only check an event's own date. Bundled changes would hide theirs.
- **One main relay**, named in the board and in each change, so there is one order.
- **Admins can remove anyone but the creator**, other admins too. Only the creator makes admins. The change that is
  dated first counts first.
- **A new key covers new writes only.** Older cards stay under older keys. Only the leaver's cards and comments are
  signed again.
- **A key is safe if nobody who has left was given it.** If two removals at once leave no safe key, `needsKey` is set and
  an admin's app makes one.
- **Changes are encrypted under the board's first key**, which everyone who was ever on it has. Titles and columns are
  sealed under the current key.
- **Computers** are keys a person adds for themselves. They can write cards and comments, nothing else, and stop
  counting when their person leaves.

## Accepted

- **Dates can be faked.** A removed admin can sign a change dated before their removal. The creator can undo it.
  Relays refusing old dates comes later.
- Someone removed can still read what was on the board before, and can see who joins or leaves later (not titles or cards).
- Older clients open the board but don't see changes to it, or cards under newer keys.
- More than about 500 events in one second can't be paged. Bulk writers must spread them out.
