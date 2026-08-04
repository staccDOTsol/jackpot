import { useEffect, useState } from "react";
import type { CurrencyBoard, GameKind, MiniGame } from "../lib/types";
import { fmtAmount, shortAddr } from "../lib/format";
import { logoFromCache, resolveLogo } from "../lib/logos";
import { Countdown } from "./Countdown";

function GameCell({
  symbol,
  game,
  now,
  onPlay,
}: {
  symbol: string;
  game: MiniGame;
  now: number;
  onPlay: (kind: GameKind) => void;
}) {
  const open = game.deadline === 0;
  return (
    <button
      className={`gamecell gamecell--${game.kind}`}
      data-component="game-cell"
      data-kind={game.kind}
      onClick={() => onPlay(game.kind)}
      aria-label={`play ${game.kind} game for ${symbol}`}
    >
      <span className="gamecell__head" data-el="gamecell-head">
        <span className="gamecell__kind" data-el="gamecell-kind">
          {game.kind === "swap" ? "SWAP" : "DONATE"}
        </span>
        <Countdown deadline={game.deadline} now={now} />
      </span>

      {open ? (
        <span className="gamecell__empty" data-el="gamecell-empty">
          open — <em data-el="gamecell-empty-em">any size crowns you</em>
        </span>
      ) : (
        <span className="gamecell__record num" data-el="gamecell-record" key={game.highScore}>
          {fmtAmount(game.highScore)} <small data-el="gamecell-sym">{symbol}</small>
        </span>
      )}

      <span className="gamecell__meta" data-el="gamecell-meta">
        <span className="gamecell__leader" data-el="gamecell-leader">
          {open ? " " : `lead ${shortAddr(game.leader)}`}
        </span>
        {game.incumbent && (
          <span className="gamecell__stream" data-el="gamecell-stream">
            <i className="dot dot--live" data-el="live-dot" aria-hidden="true" />
            {shortAddr(game.incumbent)} earns
          </span>
        )}
      </span>
    </button>
  );
}

export function BoardRow({
  board,
  now,
  onPlay,
  featured = false,
}: {
  board: CurrencyBoard;
  now: number;
  onPlay: (currency: CurrencyBoard, kind: GameKind) => void;
  featured?: boolean;
}) {
  const [logo, setLogo] = useState<string | null>(() => logoFromCache(board.address));

  useEffect(() => {
    let cancelled = false;
    const cached = logoFromCache(board.address);
    if (cached) {
      setLogo(cached);
      return;
    }
    resolveLogo(board.address).then((url) => {
      if (!cancelled) setLogo(url);
    });
    return () => {
      cancelled = true;
    };
  }, [board.address]);

  return (
    <article
      className={`boardrow${featured ? " boardrow--featured" : ""}`}
      data-component="board-row"
      data-currency={board.symbol}
      data-featured={featured ? "1" : "0"}
    >
      <header className="boardrow__head" data-el="boardrow-head">
        <h3 className="boardrow__symbol" data-el="boardrow-symbol">
          {logo ? (
            <img
              className="boardrow__logo"
              data-el="boardrow-logo"
              src={logo}
              alt=""
              width={22}
              height={22}
            />
          ) : (
            <span className="boardrow__logo boardrow__logo--ph" data-el="boardrow-logo-ph" aria-hidden="true">
              {board.symbol.slice(0, 1)}
            </span>
          )}
          {board.symbol}
          {featured && (
            <span className="boardrow__badge" data-el="boardrow-badge">
              flagship
            </span>
          )}
        </h3>
        <span className="boardrow__pools num" data-el="boardrow-pools">
          {board.pools.length} pools · rd {board.swap.round}/{board.donation.round}
        </span>
      </header>
      <div className="boardrow__games" data-el="boardrow-games">
        <GameCell symbol={board.symbol} game={board.swap} now={now} onPlay={(k) => onPlay(board, k)} />
        <GameCell symbol={board.symbol} game={board.donation} now={now} onPlay={(k) => onPlay(board, k)} />
      </div>
    </article>
  );
}
