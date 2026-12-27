'use client';

import { useCallback, useEffect, useState } from 'react';
import { useParams } from 'next/navigation';
import { useAdminAuth } from '@/lib/admin-auth';
import { mediaUrl } from '@/lib/media-url';

/** "Size: M · Color: Red" from the SKU snapshot stored on the order line. */
function skuText(skuData?: string | null): string {
  try {
    const parts = JSON.parse(skuData ?? '[]') as { attribute?: string; value?: string }[];
    return parts
      .filter((p) => p.value)
      .map((p) => (p.attribute ? `${p.attribute}: ${p.value}` : p.value))
      .join(' · ');
  } catch {
    return '';
  }
}

const NEXT: Record<string, string[]> = {
  requested: ['approved', 'rejected'],
  approved: ['picked_up'],
  picked_up: ['refunded', 'completed'],
  refunded: ['completed'],
  rejected: [],
  completed: [],
};

export default function ReturnDetailPage() {
  const { api } = useAdminAuth();
  const params = useParams();
  const id = Number(params.id);
  const [ret, setRet] = useState<any>(null);
  const [note, setNote] = useState('');
  const [refundAmount, setRefundAmount] = useState('');
  const [refundMethod, setRefundMethod] = useState('');
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    const res = await api.get<any>(`/v1/admin/order-return/${id}`);
    setRet(res);
  }, [api, id]);

  useEffect(() => {
    load().catch((e) => setError(e.message));
  }, [load]);

  if (!ret) return <p className="text-sm text-muted-foreground">Loading…</p>;

  const transition = async (status: string) => {
    try {
      await api.patch(`/v1/admin/order-return/${id}/status`, {
        status,
        note: note || undefined,
        refundAmount: refundAmount ? Number(refundAmount) : undefined,
        refundMethod: refundMethod || undefined,
      });
      setNote('');
      await load();
    } catch (e: any) {
      setError(e.message);
    }
  };

  return (
    <div className="max-w-3xl">
      <h1 className="mb-4 text-2xl font-bold">Return {ret.returnNumber}</h1>
      {error && <p className="mb-3 text-sm text-red-600">{error}</p>}
      <div className="mb-4 rounded-xl border border-border bg-card p-5">
        <p className="text-sm"><b>Order:</b> {ret.order?.orderNumber} · <b>Customer:</b> {ret.user?.name}</p>
        <p className="mt-1 text-sm"><b>Status:</b> {ret.status} · <b>Refund:</b> ৳{ret.refundAmount} {ret.refundMethod ? `(${ret.refundMethod})` : ''}</p>
        <p className="mt-1 text-sm"><b>Reason:</b> {ret.reason}</p>
        {ret.media?.length > 0 && (
          <div className="mt-3 flex flex-wrap gap-2">
            {ret.media.map((m: string) => (
              <a key={m} href={mediaUrl(m)} target="_blank" rel="noopener noreferrer">
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img src={mediaUrl(m)} alt="Customer photo" className="h-20 w-20 rounded-md border border-border object-cover" />
              </a>
            ))}
          </div>
        )}
      </div>
      <div className="mb-4 rounded-xl border border-border bg-card p-5">
        <h2 className="mb-2 font-semibold">Items</h2>
        <ul className="text-sm">
          {ret.items?.map((it: any) => (
            <li key={it.id} className="flex items-start justify-between gap-3 border-t border-border py-2">
              <span>
                <span className="font-medium">{it.orderItem?.productName ?? `Order line #${it.orderItemId}`}</span>
                {skuText(it.orderItem?.skuData) && (
                  <span className="text-muted-foreground"> · {skuText(it.orderItem?.skuData)}</span>
                )}
                {it.reason && <span className="block text-xs text-muted-foreground">{it.reason}</span>}
              </span>
              <span className="shrink-0 text-muted-foreground">
                × {it.quantity}
                {it.orderItem?.unitDiscountedPricePrice != null && ` · ৳${it.orderItem.unitDiscountedPricePrice} each`}
              </span>
            </li>
          ))}
        </ul>
      </div>
      <div className="mb-4 rounded-xl border border-border bg-card p-5">
        <h2 className="mb-3 font-semibold">Advance status</h2>
        <div className="mb-2 grid grid-cols-1 gap-2 md:grid-cols-3">
          <input placeholder="Note (optional)" className="rounded-md border border-input px-3 py-2 text-sm" value={note} onChange={(e) => setNote(e.target.value)} />
          <input placeholder="Refund amount" type="number" className="rounded-md border border-input px-3 py-2 text-sm" value={refundAmount} onChange={(e) => setRefundAmount(e.target.value)} />
          <input placeholder="Refund method" className="rounded-md border border-input px-3 py-2 text-sm" value={refundMethod} onChange={(e) => setRefundMethod(e.target.value)} />
        </div>
        <div className="flex flex-wrap gap-2">
          {(NEXT[ret.status] ?? []).map((s) => (
            <button key={s} onClick={() => transition(s)} className="rounded-md bg-primary px-3 py-1.5 text-sm font-semibold text-primary-foreground capitalize">Mark {s.replace('_', ' ')}</button>
          ))}
          {(NEXT[ret.status] ?? []).length === 0 && <p className="text-sm text-muted-foreground">No further transitions.</p>}
        </div>
      </div>
      <div className="rounded-xl border border-border bg-card p-5">
        <h2 className="mb-2 font-semibold">Status history</h2>
        <ol className="relative border-l border-border pl-4 text-sm">
          {ret.statusHistory?.map((h: any) => (
            <li key={h.id} className="mb-2">
              <span className="font-medium capitalize">{h.status.replace('_', ' ')}</span>
              {h.note && <span className="text-muted-foreground"> — {h.note}</span>}
              <div className="text-xs text-muted-foreground">{new Date(h.createdAt).toLocaleString()}</div>
            </li>
          ))}
        </ol>
      </div>
    </div>
  );
}
