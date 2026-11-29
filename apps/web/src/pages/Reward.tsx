import type { ProjectSummary } from '@nampu/types'
import { Button, cx, Icon, Plate, Progress } from '@nampu/ui'
import { useQuery } from '@tanstack/react-query'
import { useState } from 'react'
import { Link } from 'react-router'
import { PublicNav } from '../components/PublicChrome'
import { api } from '../lib/api'
import { fmt, short } from '../lib/format'
import { useIsDesktop } from '../lib/hooks'
import { useI18n } from '../lib/i18n'
import { useTheme } from '../lib/theme'
import { localized } from '../lib/translation'

const pct = (p: ProjectSummary) => (p.goalSats ? Math.round((p.raisedSats / p.goalSats) * 100) : null)
const ended = (p: ProjectSummary) => p.status === 'closed' || (p.endsAt !== null && p.endsAt <= Date.now())

/** /reward: the three most-funded projects of all time (closed ones included). */
export default function RewardPage() {
  const desktop = useIsDesktop()
  const { t, lang } = useI18n()
  const top = useQuery({ queryKey: ['top-projects'], queryFn: () => api.topProjects(3), staleTime: 60_000 })
  const items = (top.data?.projects ?? []).map((p) => localized(p, lang))
  // Ranks whose card has been turned over; resets on reload.
  const [revealed, setRevealed] = useState<ReadonlySet<number>>(new Set())
  const reveal = (rank: number) => setRevealed((r) => new Set(r).add(rank))

  return (
    <div className={cx('min-h-dvh', desktop && 'mx-auto max-w-[1280px]')}>
      {desktop ? <PublicNav current="top" /> : <MobileHeader />}
      <main className={desktop ? 'px-10 pt-11 pb-16' : 'px-5 pt-2 pb-12'}>
        <h6 className="flex items-center gap-1.5 text-neutral-700">
          <Icon name="trending" />
          {t.topNav}
        </h6>
        <h1 className={cx('m-0 mb-2 font-normal', desktop ? 'text-[44px] leading-[1.15]' : 'text-[30px] leading-[1.25]')}>{t.topTitle}</h1>
        <p className="m-0 mb-8 text-neutral-700">{t.topSub}</p>

        {top.isPending ? (
          <div className={cx('grid gap-7', desktop && 'grid-cols-3')}>
            {Array.from({ length: 3 }, (_, i) => (
              <div key={i} className="aspect-[16/10] animate-pulse rounded-sm bg-neutral-200" />
            ))}
          </div>
        ) : items.length ? (
          // Desktop podium: 2 · 1 · 3, with #1 wider and raised. Mobile keeps 1 · 2 · 3 top to bottom.
          <ol className={cx('m-0 grid list-none gap-7 p-0', desktop && 'grid-cols-[minmax(0,1fr)_minmax(0,1.3fr)_minmax(0,1fr)] items-end gap-8')}>
            {items.map((p, i) => (
              <li key={p.id} className={cx(desktop && PODIUM[i])}>
                <FlipCard rank={i + 1} desktop={desktop} revealed={revealed.has(i + 1)} onReveal={() => reveal(i + 1)}>
                  <RankedProject p={p} rank={i + 1} desktop={desktop} />
                </FlipCard>
              </li>
            ))}
          </ol>
        ) : (
          <p className="py-5 text-neutral-600">{top.isError ? t.emptyCat : t.topEmpty}</p>
        )}

        <div className="mt-10 flex justify-center">
          <Link to="/" className="btn btn-secondary h-11 px-5 text-[15px]">
            <Icon name="compass" />
            {t.topBrowse}
          </Link>
        </div>
      </main>
    </div>
  )
}

/** Grid placement by rank index on desktop: #1 in the middle column, raised above #2 and #3. */
const PODIUM = ['order-2 pb-14', 'order-1', 'order-3']

/**
 * A card that starts face down (rank only) and turns over on click to show the project.
 * Both faces share one grid cell, so the card keeps the size of the revealed face throughout.
 */
function FlipCard({ rank, desktop, revealed, onReveal, children }: { rank: number; desktop: boolean; revealed: boolean; onReveal: () => void; children: React.ReactNode }) {
  const { t } = useI18n()
  const first = rank === 1
  return (
    <div className="grid perspective-[1600px]">
      <div className={cx('grid transition-transform duration-700 ease-out transform-3d motion-reduce:transition-none', revealed && 'rotate-y-180')}>
        <button
          type="button"
          inert={revealed}
          onClick={onReveal}
          aria-label={t.topRevealAria.replace('{n}', String(rank))}
          className={cx(
            'flex cursor-pointer flex-col rounded-md border bg-transparent p-5 text-left text-fg backface-hidden [grid-area:1/1]',
            'transition-[box-shadow,border-color] hover:border-accent-400 hover:shadow-md focus-visible:border-accent',
            first ? 'border-accent-400 shadow-md' : 'border-divider',
            first && desktop && 'p-6',
          )}
        >
          <span className="flex items-end gap-2">
            <RankNumber rank={rank} desktop={desktop} />
            {first && <Icon name="trophy" size={desktop ? 32 : 26} className="mb-1.5 text-accent-700" />}
          </span>
          <span className="mt-2 flex flex-1 flex-col items-center justify-center gap-3 rounded-sm border border-dashed border-divider py-10">
            <span className={cx('font-heading leading-none text-accent-700', first && desktop ? 'text-[120px]' : 'text-[88px]')}>?</span>
            <span className="text-sm text-neutral-700">{t.topReveal}</span>
          </span>
        </button>
        <div inert={!revealed} className="rotate-y-180 backface-hidden [grid-area:1/1]">
          {children}
        </div>
      </div>
    </div>
  )
}

function RankNumber({ rank, desktop }: { rank: number; desktop: boolean }) {
  const first = rank === 1
  return (
    <span
      className={cx('tnum font-heading leading-[0.9]', first ? 'text-accent-700' : 'text-transparent', first && desktop ? 'text-[84px]' : 'text-[56px]')}
      style={first ? undefined : { WebkitTextStroke: '1px var(--color-accent)' }}
    >{`0${rank}`}</span>
  )
}

function RankedProject({ p, rank, desktop }: { p: ProjectSummary; rank: number; desktop: boolean }) {
  const { t } = useI18n()
  const first = rank === 1
  return (
    <Link
      to={`/p/${p.slug}`}
      className={cx(
        'group block text-fg no-underline hover:text-fg',
        first && 'rounded-md border border-accent-400 p-5 shadow-md transition-shadow hover:shadow-lg',
        first && desktop && 'p-6',
      )}
    >
      <div className="mb-2 flex items-end justify-between">
        <span className="flex items-end gap-2">
          <RankNumber rank={rank} desktop={desktop} />
          {first && <Icon name="trophy" size={desktop ? 32 : 26} className="mb-1.5 text-accent-700" />}
        </span>
        {ended(p) && <span className="text-xs tracking-[0.08em] text-neutral-600 uppercase">{t.topClosed}</span>}
      </div>
      <Plate src={p.coverUrl} />
      <div className={cx('mt-3 mb-1 font-heading leading-[1.3] font-semibold group-hover:text-accent-700', first && desktop ? 'text-[28px]' : 'text-[22px]')}>{p.title}</div>
      {p.summary && <p className="m-0 mb-2.5 text-sm text-neutral-700">{p.summary}</p>}
      <Progress value={p.goalSats ? p.raisedSats / p.goalSats : 0} />
      <div className="tnum mt-1.5 flex justify-between text-[13px]">
        <span>
          <b className="font-semibold">{short(p.raisedSats)}</b>
          {p.goalSats ? ` / ${short(p.goalSats)}` : ''} sats{pct(p) !== null ? ` · ${pct(p)}%` : ''}
        </span>
        <span className="text-neutral-600">{`${fmt(p.supporterCount)} ${t.backers}`}</span>
      </div>
    </Link>
  )
}

function MobileHeader() {
  const { t, lang, toggleLang } = useI18n()
  const { theme, toggleTheme } = useTheme()
  return (
    <div className="flex items-center gap-0.5 pt-1.5 pr-3.5 pb-1.5 pl-5">
      <Link to="/" className="mr-auto font-heading text-[24px] font-medium text-fg no-underline hover:text-fg">
        ล้นหลาม
      </Link>
      <Button variant="ghost" plain className="text-[13px]" onClick={toggleLang}>
        {lang === 'th' ? 'EN' : 'TH'}
      </Button>
      <Button variant="ghost" plain iconOnly icon={theme === 'dark' ? 'sun' : 'moon'} aria-label={t.switchTheme} onClick={toggleTheme} />
    </div>
  )
}
