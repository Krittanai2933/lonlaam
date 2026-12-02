import type { CreateLedgerEntryRequest, GetTransparencyResponse, LedgerCategory, LedgerCurrency, LedgerDirection, LedgerEntry } from '@nampu/types'
import { LEDGER_CATEGORIES, LEDGER_CURRENCIES, LIMITS } from '@nampu/types'
import { Brand, Button, Chip, cx, Field, Icon, Input, Notice, Seg, Spinner, Tag, Textarea } from '@nampu/ui'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useRef, useState } from 'react'
import { Link, useNavigate } from 'react-router'
import { PublicNav } from '../components/PublicChrome'
import { api, errorText } from '../lib/api'
import { useAuth } from '../lib/auth'
import { fmtDate, money } from '../lib/format'
import { useIsDesktop } from '../lib/hooks'
import { useI18n } from '../lib/i18n'

const transparencyKey = ['transparency'] as const
const EXPENSE = LEDGER_CATEGORIES.expense

/** A YYYY-MM-DD calendar date as local midnight, so it formats as the same day in every timezone. */
const dayMs = (d: string) => {
  const [y, m, day] = d.split('-').map(Number)
  return new Date(y!, m! - 1, day!).getTime()
}

const today = () => {
  const d = new Date()
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

/** Owner check from GET /api/me. Keyed by token: the shared `me` cache can hold a Creator without the flag (login, PATCH /api/me). */
function useIsPlatformOwner() {
  const { token } = useAuth()
  const q = useQuery({ queryKey: ['platformOwner', token], queryFn: async () => (await api.me()).isPlatformOwner, enabled: !!token, staleTime: 5 * 60_000 })
  return !!token && q.data === true
}

type Editing = { kind: 'new' } | { kind: 'edit'; id: string } | null

export default function TransparencyPage() {
  const desktop = useIsDesktop()
  const { t, f, lang } = useI18n()
  const navigate = useNavigate()
  const owner = useIsPlatformOwner()
  const data = useQuery({ queryKey: transparencyKey, queryFn: api.transparency, staleTime: 15_000 })
  const [editing, setEditing] = useState<Editing>(null)

  const entries = data.data?.entries ?? []
  const updatedAt = entries.length ? Math.max(...entries.map((e) => e.updatedAt)) : null

  return (
    <div className="min-h-screen bg-bg">
      {desktop ? (
        <PublicNav />
      ) : (
        <div className="flex items-center justify-between px-3 pt-1">
          <Button variant="ghost" plain iconOnly icon="chevL" aria-label={t.back} onClick={() => navigate('/')} />
          <Link to="/" className="nav-brand">
            <Brand />
          </Link>
          <span className="w-10" />
        </div>
      )}
      <main className="mx-auto flex w-full max-w-[880px] flex-col gap-8 px-4 pt-6 pb-16 lg:px-10 lg:pt-10">
        <header className="flex flex-col gap-1.5">
          <h1 className="m-0 text-[30px] leading-[1.25] font-medium lg:text-[40px]">{t.trTitle}</h1>
          <p className="m-0 max-w-[640px] text-neutral-700">{t.trBody}</p>
          {updatedAt !== null && <p className="m-0 text-sm text-neutral-600">{f(t.trUpdated, { date: fmtDate(updatedAt, lang) })}</p>}
        </header>
        {data.isPending ? (
          <Spinner size={20} />
        ) : data.isError ? (
          <Notice tone="danger">{errorText(data.error, t)}</Notice>
        ) : (
          <>
            <Totals data={data.data} />
            <Breakdown entries={entries} />
            <section className="flex flex-col gap-3" aria-labelledby="tr-entries">
              <div className="flex items-center justify-between gap-3 border-b border-divider pb-2">
                <h2 id="tr-entries" className="m-0 text-[24px] font-medium">
                  {t.trEntries}
                </h2>
                {owner && editing?.kind !== 'new' && (
                  <Button variant="primary" icon="plus" onClick={() => setEditing({ kind: 'new' })}>
                    {t.trAdd}
                  </Button>
                )}
              </div>
              {owner && editing?.kind === 'new' && <EntryForm onDone={() => setEditing(null)} />}
              {entries.length === 0 && editing?.kind !== 'new' && <p className="m-0 py-4 text-neutral-600">{t.trEmpty}</p>}
              <ol className="m-0 flex list-none flex-col p-0">
                {entries.map((e) =>
                  owner && editing?.kind === 'edit' && editing.id === e.id ? (
                    <li key={e.id} className="border-b border-divider py-3">
                      <EntryForm entry={e} onDone={() => setEditing(null)} />
                    </li>
                  ) : (
                    <EntryRow key={e.id} entry={e} onEdit={owner ? () => setEditing({ kind: 'edit', id: e.id }) : undefined} />
                  ),
                )}
              </ol>
            </section>
          </>
        )}
      </main>
    </div>
  )
}

// ─── Totals ───────────────────────────────────────────────────────────────────

function Totals({ data }: { data: GetTransparencyResponse }) {
  const { t, f } = useI18n()
  return (
    <section className="grid gap-4 lg:grid-cols-2">
      {LEDGER_CURRENCIES.map((c) => {
        const { income, expense } = data.totals[c]
        const cells: [string, number][] = [
          [t.trReceived, income],
          [t.trSpent, expense],
          [t.trBalance, income - expense],
        ]
        return (
          <div key={c} className="flex flex-col gap-3 rounded-md border border-divider p-4" data-testid={`totals-${c}`}>
            <div className="text-xs tracking-[0.08em] text-neutral-600 uppercase">{c === 'SAT' ? 'Bitcoin (sats)' : 'Baht (THB)'}</div>
            <dl className="m-0 grid grid-cols-3 gap-3">
              {cells.map(([label, amount], i) => (
                <div key={label} className="flex min-w-0 flex-col gap-0.5">
                  <dt className="text-[13px] text-neutral-700">{label}</dt>
                  <dd className={cx('m-0 text-[18px] leading-[1.2] font-semibold break-words lg:text-[22px]', i === 2 && 'text-accent-700')}>{money(amount, c)}</dd>
                </div>
              ))}
            </dl>
            {c === 'SAT' && data.sprinkleShare.count > 0 && (
              <p className="m-0 flex items-start gap-2 border-t border-divider pt-3 text-[13px] text-neutral-700">
                <Tag tone="accent" icon="refresh" className="flex-none">
                  {t.trAuto}
                </Tag>
                <span>{f(t.trAutoShare, { amount: money(data.sprinkleShare.sats, 'SAT'), count: data.sprinkleShare.count })}</span>
              </p>
            )}
          </div>
        )
      })}
    </section>
  )
}

// ─── Spending by category: one tall segmented bar per currency ──────────────

/** Whole-number shares that add up to exactly 100 (largest remainder). */
function shares(amounts: number[]): number[] {
  const total = amounts.reduce((a, b) => a + b, 0)
  if (total === 0) return amounts.map(() => 0)
  const raw = amounts.map((a) => (a / total) * 100)
  const out = raw.map(Math.floor)
  const left = 100 - out.reduce((a, b) => a + b, 0)
  const order = raw.map((r, i) => [r - out[i]!, i] as const).sort((a, b) => b[0] - a[0])
  for (let k = 0; k < left; k++) out[order[k]![1]]! += 1
  return out
}

function Breakdown({ entries }: { entries: LedgerEntry[] }) {
  const { t } = useI18n()
  const bars = LEDGER_CURRENCIES.map((currency) => {
    const parts = EXPENSE.map((category, slot) => ({
      category,
      slot,
      amount: entries.filter((e) => e.direction === 'expense' && e.currency === currency && e.category === category).reduce((a, e) => a + e.amount, 0),
    })).filter((p) => p.amount > 0)
    return { currency, parts, pct: shares(parts.map((p) => p.amount)) }
  }).filter((b) => b.parts.length > 0)

  return (
    <section className="flex flex-col gap-4" aria-labelledby="tr-breakdown">
      <h2 id="tr-breakdown" className="m-0 border-b border-divider pb-2 text-[24px] font-medium">
        {t.trBreakdown}
      </h2>
      {bars.length === 0 && <p className="m-0 text-neutral-600">{t.trNoSpending}</p>}
      {bars.map(({ currency, parts, pct }) => (
        <figure key={currency} className="m-0 flex flex-col gap-2.5" data-testid={`breakdown-${currency}`}>
          <figcaption className="text-xs tracking-[0.08em] text-neutral-600 uppercase">{currency === 'SAT' ? 'sats' : 'THB'}</figcaption>
          <div
            role="img"
            aria-label={parts.map((p, i) => `${t.trCats[p.category]} ${money(p.amount, currency)} (${pct[i]}%)`).join(', ')}
            className="flex h-7 gap-[2px]"
          >
            {parts.map((p, i) => (
              <div
                key={p.category}
                title={`${t.trCats[p.category]} · ${money(p.amount, currency)} · ${pct[i]}%`}
                className={cx('flex min-w-[3px] items-center overflow-hidden rounded-md px-1.5 text-xs font-semibold', p.slot === 3 ? 'text-[#0b0b0b] dark:text-white' : 'text-white')}
                style={{ flexGrow: p.amount, flexBasis: 0, background: `var(--color-series-${p.slot + 1})` }}
              >
                {pct[i]! >= 8 && <span className="tnum">{`${pct[i]}%`}</span>}
              </div>
            ))}
          </div>
          <ul className="m-0 flex list-none flex-wrap gap-x-5 gap-y-1.5 p-0 text-[13px]">
            {parts.map((p) => (
              <li key={p.category} className="flex items-center gap-1.5">
                <span aria-hidden className="size-2.5 rounded-sm" style={{ background: `var(--color-series-${p.slot + 1})` }} />
                <span className="text-neutral-700">{t.trCats[p.category]}</span>
                <span className="tnum font-medium">{money(p.amount, currency)}</span>
              </li>
            ))}
          </ul>
        </figure>
      ))}
    </section>
  )
}

// ─── Entries ──────────────────────────────────────────────────────────────────

function EntryRow({ entry: e, onEdit }: { entry: LedgerEntry; onEdit?: () => void }) {
  const { t, lang } = useI18n()
  const income = e.direction === 'income'
  return (
    <li className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-4 gap-y-1 border-b border-divider py-3" data-testid="ledger-entry">
      <div className="flex min-w-0 flex-col gap-1">
        <div className="font-heading text-[19px] leading-[1.3] font-semibold break-words">{e.title}</div>
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[13px] text-neutral-600">
          <span>{fmtDate(dayMs(e.occurredOn), lang)}</span>
          <Tag tone={income ? 'success' : 'neutral'}>{`${income ? t.trIncome : t.trExpense} · ${t.trCats[e.category]}`}</Tag>
          {e.receiptUrl && (
            <a href={e.receiptUrl} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1">
              <Icon name="image" size={14} />
              {t.trViewReceipt}
            </a>
          )}
        </div>
        {e.note && <p className="m-0 text-sm whitespace-pre-line text-neutral-700">{e.note}</p>}
      </div>
      <div className="flex flex-col items-end gap-1">
        <span className={cx('tnum text-[17px] font-semibold whitespace-nowrap', income && 'text-success')}>{`${income ? '+' : '-'}${money(e.amount, e.currency)}`}</span>
        {onEdit && (
          <Button variant="ghost" icon="edit" className="h-8" onClick={onEdit} aria-label={`${t.edit} ${e.title}`}>
            {t.edit}
          </Button>
        )}
      </div>
    </li>
  )
}

interface Draft {
  direction: LedgerDirection
  category: LedgerCategory
  currency: LedgerCurrency
  amount: string
  occurredOn: string
  title: string
  note: string
  receiptUrl: string | null
}

const toDraft = (e?: LedgerEntry): Draft =>
  e
    ? { direction: e.direction, category: e.category, currency: e.currency, amount: String(e.currency === 'SAT' ? e.amount : e.amount / 100), occurredOn: e.occurredOn, title: e.title, note: e.note, receiptUrl: e.receiptUrl }
    : { direction: 'expense', category: 'infra', currency: 'THB', amount: '', occurredOn: today(), title: '', note: '', receiptUrl: null }

/** The typed amount in minor units, or null when it is not a positive amount for the currency. */
function parseAmount(text: string, currency: LedgerCurrency): number | null {
  const s = text.replace(/[,\s]/g, '')
  const ok = currency === 'SAT' ? /^\d+$/.test(s) : /^\d+(\.\d{1,2})?$/.test(s)
  if (!ok) return null
  const n = currency === 'SAT' ? Number(s) : Math.round(Number(s) * 100)
  return n >= LIMITS.ledger.amount.min && n <= LIMITS.ledger.amount.max ? n : null
}

function EntryForm({ entry, onDone }: { entry?: LedgerEntry; onDone: () => void }) {
  const { t, f } = useI18n()
  const qc = useQueryClient()
  const [d, setD] = useState(() => toDraft(entry))
  const [busy, setBusy] = useState<'save' | 'delete' | 'upload' | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [touched, setTouched] = useState(false)
  const fileRef = useRef<HTMLInputElement>(null)
  const set = <K extends keyof Draft>(k: K, v: Draft[K]) => setD((p) => ({ ...p, [k]: v }))
  const amount = parseAmount(d.amount, d.currency)
  const title = d.title.trim()

  const run = async (kind: 'save' | 'delete' | 'upload', fn: () => Promise<void>) => {
    setBusy(kind)
    setError(null)
    try {
      await fn()
    } catch (e) {
      setError(errorText(e, t))
    } finally {
      setBusy(null)
    }
  }

  const save = () => {
    setTouched(true)
    if (amount === null || !title || !d.occurredOn) return
    void run('save', async () => {
      const body = { direction: d.direction, category: d.category, currency: d.currency, amount, occurredOn: d.occurredOn, title, note: d.note.trim(), receiptUrl: d.receiptUrl } as CreateLedgerEntryRequest
      if (entry) await api.updateLedgerEntry(entry.id, body)
      else await api.createLedgerEntry(body)
      await qc.invalidateQueries({ queryKey: transparencyKey })
      onDone()
    })
  }

  const remove = () => {
    if (!entry || !window.confirm(f(t.trDeleteConfirm, { title: entry.title }))) return
    void run('delete', async () => {
      await api.deleteLedgerEntry(entry.id)
      await qc.invalidateQueries({ queryKey: transparencyKey })
      onDone()
    })
  }

  const upload = (file: File) =>
    void run('upload', async () => {
      set('receiptUrl', (await api.uploadReceipt(file)).url)
    })

  return (
    <form
      className="flex flex-col gap-4 rounded-md border border-accent-300 bg-[color-mix(in_srgb,var(--color-accent-100)_40%,transparent)] p-4"
      aria-label={entry ? `${t.edit} ${entry.title}` : t.trAdd}
      onSubmit={(e) => {
        e.preventDefault()
        save()
      }}
    >
      <div className="flex flex-wrap gap-4">
        <div className="field">
          <label>{t.trDirection}</label>
          <Seg<LedgerDirection>
            aria-label={t.trDirection}
            options={[
              { value: 'expense', label: t.trExpense },
              { value: 'income', label: t.trIncome },
            ]}
            value={d.direction}
            onChange={(v) => setD((p) => ({ ...p, direction: v, category: (LEDGER_CATEGORIES[v] as readonly LedgerCategory[]).includes(p.category) ? p.category : LEDGER_CATEGORIES[v][0] }))}
          />
        </div>
        <div className="field">
          <label>{t.trCurrency}</label>
          <Seg<LedgerCurrency> aria-label={t.trCurrency} options={LEDGER_CURRENCIES.map((c) => ({ value: c, label: c === 'SAT' ? 'sats' : 'THB' }))} value={d.currency} onChange={(v) => set('currency', v)} />
        </div>
      </div>
      <div className="field">
        <label>{t.trCategory}</label>
        <div className="flex flex-wrap gap-2" role="radiogroup" aria-label={t.trCategory}>
          {(LEDGER_CATEGORIES[d.direction] as readonly LedgerCategory[]).map((c) => (
            <Chip key={c} role="radio" aria-checked={d.category === c} selected={d.category === c} onClick={() => set('category', c)}>
              {t.trCats[c]}
            </Chip>
          ))}
        </div>
      </div>
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label={t.trAmount} hint={d.currency === 'SAT' ? t.trAmountSat : t.trAmountThb} error={touched && amount === null ? t.trAmountInvalid : undefined}>
          {(id) => <Input id={id} inputMode={d.currency === 'SAT' ? 'numeric' : 'decimal'} className="tnum" value={d.amount} onChange={(e) => set('amount', e.target.value)} />}
        </Field>
        <Field label={t.trDate}>{(id) => <Input id={id} type="date" required value={d.occurredOn} max={today()} onChange={(e) => set('occurredOn', e.target.value)} />}</Field>
      </div>
      <Field label={t.trEntryTitle} error={touched && !title ? t.trTitleRequired : undefined}>
        {(id) => <Input id={id} required maxLength={LIMITS.title.max} value={d.title} onChange={(e) => set('title', e.target.value)} />}
      </Field>
      <Field label={t.trNote} counter={`${d.note.length} / ${LIMITS.ledger.note.max}`}>
        {(id) => <Textarea id={id} maxLength={LIMITS.ledger.note.max} value={d.note} onChange={(e) => set('note', e.target.value)} />}
      </Field>
      <div className="field">
        <label>{t.trReceipt}</label>
        <input
          ref={fileRef}
          type="file"
          accept={LIMITS.cover.types.join(',')}
          hidden
          aria-label={t.trUploadReceipt}
          onChange={(e) => {
            if (e.target.files?.[0]) upload(e.target.files[0])
            e.target.value = ''
          }}
        />
        <div className="flex flex-wrap items-center gap-2">
          {d.receiptUrl && (
            <a href={d.receiptUrl} target="_blank" rel="noreferrer">
              <img src={d.receiptUrl} alt={t.trReceipt} className="h-16 w-16 rounded-md border border-divider object-cover" />
            </a>
          )}
          <Button icon="image" loading={busy === 'upload'} onClick={() => fileRef.current?.click()}>
            {t.trUploadReceipt}
          </Button>
          {d.receiptUrl && (
            <Button variant="ghost" icon="x" onClick={() => set('receiptUrl', null)}>
              {t.trRemoveReceipt}
            </Button>
          )}
        </div>
      </div>
      {error && <Notice tone="danger">{error}</Notice>}
      <div className="flex flex-wrap items-center gap-2">
        <Button type="submit" variant="primary" icon="check" loading={busy === 'save'} disabled={busy !== null && busy !== 'save'}>
          {t.trSave}
        </Button>
        <Button onClick={onDone} disabled={busy !== null}>
          {t.trCancel}
        </Button>
        {entry && (
          <Button variant="ghost" icon="x" className="ml-auto text-danger" loading={busy === 'delete'} disabled={busy !== null && busy !== 'delete'} onClick={remove}>
            {t.trDelete}
          </Button>
        )}
      </div>
    </form>
  )
}
