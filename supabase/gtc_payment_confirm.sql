-- Khusus tabel gtc_ pada database yang sudah berjalan.
-- Jalankan SATU KALI. Tidak otomatis menyetujui notifikasi MacroDroid.
-- Hanya dipanggil oleh backend tepercaya SETELAH pembayaran diverifikasi
-- melalui mutasi resmi atau konfirmasi penyedia pembayaran.
CREATE OR REPLACE FUNCTION public.gtc_confirm_topup(
  p_topup_id uuid,
  p_event_key text
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE
  v_topup public.gtc_topups%ROWTYPE;
  v_notification public.gtc_payment_notifications%ROWTYPE;
  v_balance bigint;
  v_reference text;
BEGIN
  SELECT * INTO v_topup FROM public.gtc_topups
    WHERE id = p_topup_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Invoice tidak ditemukan'; END IF;
  IF v_topup.status = 'paid' THEN
    RETURN jsonb_build_object('status','already_paid','topup_id',v_topup.id);
  END IF;
  IF v_topup.status <> 'pending' THEN
    RAISE EXCEPTION 'Invoice tidak pending: %',v_topup.status;
  END IF;

  SELECT * INTO v_notification FROM public.gtc_payment_notifications
    WHERE event_key = p_event_key FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Notifikasi tidak ditemukan'; END IF;
  IF v_notification.status <> 'review' THEN
    RAISE EXCEPTION 'Notifikasi sudah diproses atau tidak valid';
  END IF;
  IF v_notification.parsed_amount <> v_topup.total_amount THEN
    RAISE EXCEPTION 'Nominal tidak sesuai';
  END IF;
  IF v_notification.created_at < v_topup.created_at
     OR v_notification.created_at > v_topup.expires_at THEN
    RAISE EXCEPTION 'Notifikasi di luar masa berlaku invoice';
  END IF;

  v_reference := 'topup:' || v_topup.id::text;
  IF EXISTS (SELECT 1 FROM public.gtc_wallet_transactions
             WHERE reference_id = v_reference) THEN
    RAISE EXCEPTION 'Riwayat kredit sudah ada; periksa konsistensi data';
  END IF;

  UPDATE public.gtc_topups SET status='paid',paid_at=now(),
    notification_key=p_event_key
    WHERE id=v_topup.id AND status='pending';
  IF NOT FOUND THEN RAISE EXCEPTION 'Invoice tidak bisa diperbarui'; END IF;

  UPDATE public.gtc_wallets
    SET balance_idr=balance_idr+v_topup.amount_idr,updated_at=now()
    WHERE telegram_id=v_topup.telegram_id
    RETURNING balance_idr INTO v_balance;
  IF NOT FOUND THEN RAISE EXCEPTION 'Wallet tidak ditemukan'; END IF;

  INSERT INTO public.gtc_wallet_transactions
    (telegram_id,kind,amount_idr,reference_id)
    VALUES (v_topup.telegram_id,'topup',v_topup.amount_idr,v_reference);

  UPDATE public.gtc_payment_notifications
    SET status='credited',topup_id=v_topup.id
    WHERE event_key=p_event_key AND status='review';
  IF NOT FOUND THEN RAISE EXCEPTION 'Notifikasi gagal diselesaikan'; END IF;

  RETURN jsonb_build_object('status','credited','topup_id',v_topup.id,
    'telegram_id',v_topup.telegram_id,'amount',v_topup.amount_idr,
    'balance',v_balance);
END;
$$;
REVOKE ALL ON FUNCTION public.gtc_confirm_topup(uuid,text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.gtc_confirm_topup(uuid,text) TO service_role;
