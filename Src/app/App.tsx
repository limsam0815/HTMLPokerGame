import { useEffect, useState } from 'preact/hooks';
import { APP_META } from './app-meta';
import { ChallengeStartError, type ProductionChallenge, type createProductionChallengeStarter } from './production-challenge';

interface AppProps {
  readonly startChallenge: ReturnType<typeof createProductionChallengeStarter>['start'];
}

function FirstHand({ challenge }: { readonly challenge: ProductionChallenge }) {
  const [view, setView] = useState(challenge.read);
  useEffect(() => {
    if (view.phase !== 'READY' && view.phase !== 'WAITING') return;
    const timer = window.setInterval(() => setView(challenge.read()), 200);
    return () => window.clearInterval(timer);
  }, [challenge, view.phase]);

  const isHumanTurn = view.currentActorId === view.humanPlayerId;
  const state = view.phase === 'SETTLED' ? '首手已结算并归档'
    : view.phase === 'READY' ? '正在确认结算与归档'
      : view.workerFailure ? `首手已暂停（${view.workerFailure}）`
        : view.phase !== 'WAITING' ? '首手运行已停止'
          : isHumanTurn ? '轮到你行动' : 'AI 正在行动';

  return (
    <>
      <h2 data-challenge-id={view.identity.challengeId} data-hand-id={view.identity.handId}
        data-actor={view.currentActorId ?? ''} data-street={view.street}>双人 D{view.difficultyLevel} · 首手</h2>
      <p class="status" role="status">{state}</p>
      <p>盲注 {view.smallBlind_u * view.pointsPerUnit} / {view.bigBlind_u * view.pointsPerUnit}
        {view.blindGrowth === 'none' && ' · 整局固定'} · 托管 <strong data-escrow-u={view.held_u}>{view.held_u * view.pointsPerUnit}</strong></p>
      <ol class="seat-list" aria-label="九个固定座位">
        {view.seats.map(({ seatId, player }) => (
          <li key={seatId} data-seat={seatId} data-player={player?.id} data-initial-u={player?.initial_u}
            data-available-u={player?.available_u} data-paid-u={player?.paid_u}>
            <strong>{seatId}</strong>{' '}
            {player ? (
              <>
                {player.id === view.humanPlayerId ? '你' : `AI · ${player.personality}×${player.intelligence}`}
                {' · '}{player.positions.join('/')}
                {' · '}{player.available_u * view.pointsPerUnit} 点
              </>
            ) : '空座'}
          </li>
        ))}
      </ol>
      <p aria-label="我的底牌">我的底牌 {view.ownHoleCards.map((card) => (
        <span key={card.id} class="hole-card" data-card={card.id}>{card.rank} {card.suit}</span>
      ))}</p>
      {view.canFold && <button type="button" onClick={() => {
        challenge.fold();
        setView(challenge.read());
      }}>弃牌</button>}
    </>
  );
}

export function App({ startChallenge }: AppProps) {
  const [challenge, setChallenge] = useState<ProductionChallenge>();
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState<ChallengeStartError>();

  async function start() {
    setPending(true);
    setFailure(undefined);
    try {
      setChallenge(await startChallenge({ playerCount: 2, difficultyLevel: 0 }));
    } catch (error) {
      setFailure(error instanceof ChallengeStartError ? error : new ChallengeStartError('START_FAILED', false));
    } finally {
      setPending(false);
    }
  }

  return (
    <main class="initialization-page">
      <section class="initialization-panel" aria-labelledby="page-title">
        <h1 id="page-title">{APP_META.projectName}</h1>
        {challenge ? <FirstHand challenge={challenge} /> : (
          <>
            <button type="button" onClick={start} disabled={pending || failure?.retryable === false}>
              {pending ? '正在创建挑战…' : '开始双人 D0 挑战'}
            </button>
            {failure && <p role="alert">开局失败（{failure.code}）。{failure.retryable ? '可重试。' : '本次开局已停止。'}</p>}
          </>
        )}
      </section>
    </main>
  );
}
