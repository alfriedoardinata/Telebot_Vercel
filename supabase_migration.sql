-- =====================================================================
-- MIGRASI DATABASE SUPABASE — TOKO TUMBAL BOT
-- Jalankan 1x di Supabase Dashboard -> SQL Editor -> Run
-- Aman dijalankan ulang (menggunakan IF NOT EXISTS / CREATE OR REPLACE)
-- =====================================================================

-- 1. Update tabel products (dukungan soft delete & tipe pengiriman)
ALTER TABLE products
  ADD COLUMN IF NOT EXISTS is_active BOOLEAN NOT NULL DEFAULT TRUE,
  ADD COLUMN IF NOT EXISTS delivery_type TEXT NOT NULL DEFAULT 'AUTO_TXT',
  ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ;

-- Set produk Slot Tumbal (id = 1) sebagai pengiriman MANUAL
UPDATE products
SET delivery_type = 'MANUAL'
WHERE id = 1 OR LOWER(name) LIKE '%slot tumbal%';

CREATE INDEX IF NOT EXISTS idx_products_active ON products (is_active, id);

-- 2. Index tambahan pada product_stocks untuk performa ambil stok
CREATE INDEX IF NOT EXISTS idx_product_stocks_available
  ON product_stocks (product_id, is_used)
  WHERE is_used = FALSE;

-- 3. Update tabel transactions (dukungan Hybrid: Saldo & QRIS Sibagi)
ALTER TABLE transactions
  ADD COLUMN IF NOT EXISTS quantity INTEGER NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS payment_method TEXT NOT NULL DEFAULT 'QRIS_SIBAGI',
  ADD COLUMN IF NOT EXISTS payment_id TEXT,
  ADD COLUMN IF NOT EXISTS invoice TEXT,
  ADD COLUMN IF NOT EXISTS total_amount BIGINT,
  ADD COLUMN IF NOT EXISTS expired_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS paid_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

CREATE INDEX IF NOT EXISTS idx_transactions_user_id ON transactions (user_id, id DESC);
CREATE INDEX IF NOT EXISTS idx_transactions_payment_id ON transactions (payment_id);

-- 4. Tabel users (menyimpan profil & saldo user)
CREATE TABLE IF NOT EXISTS users (
  user_id BIGINT PRIMARY KEY,
  username TEXT,
  first_name TEXT,
  balance BIGINT NOT NULL DEFAULT 0 CHECK (balance >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 5. Tabel topups (riwayat topup QRIS Sibagi, tambah saldo admin, & auto-refund)
CREATE TABLE IF NOT EXISTS topups (
  id BIGSERIAL PRIMARY KEY,
  invoice TEXT NOT NULL UNIQUE,
  user_id BIGINT NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
  amount BIGINT NOT NULL CHECK (amount > 0),
  total_amount BIGINT NOT NULL CHECK (total_amount >= amount),
  payment_id TEXT UNIQUE,
  source TEXT NOT NULL DEFAULT 'SIBAGI_QRIS',
  note TEXT,
  status TEXT NOT NULL DEFAULT 'PENDING',
  expired_at TIMESTAMPTZ,
  paid_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_topups_user_id ON topups (user_id, id DESC);
CREATE INDEX IF NOT EXISTS idx_topups_status ON topups (status);

-- 6. Tabel user_states (menyimpan state interaktif admin & user di Vercel Serverless)
CREATE TABLE IF NOT EXISTS user_states (
  user_id BIGINT PRIMARY KEY,
  state TEXT NOT NULL,
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- =====================================================================
-- RPC FUNCTIONS ATOMIC (ANTI DOUBLE-CREDIT & ANTI SALDO MINUS)
-- =====================================================================

-- A. Konfirmasi Topup QRIS Sibagi -> PAID + Tambah Saldo dalam 1 transaksi DB
CREATE OR REPLACE FUNCTION confirm_topup_and_credit(
  p_topup_id BIGINT,
  p_user_id BIGINT
)
RETURNS TABLE(credited BOOLEAN, added_amount BIGINT, new_balance BIGINT)
LANGUAGE plpgsql
AS $$
DECLARE
  v_amount BIGINT;
  v_new_balance BIGINT;
BEGIN
  UPDATE topups
  SET status = 'PAID', paid_at = NOW()
  WHERE id = p_topup_id
    AND user_id = p_user_id
    AND status = 'PENDING'
  RETURNING amount INTO v_amount;

  IF NOT FOUND THEN
    SELECT balance INTO v_new_balance FROM users WHERE user_id = p_user_id;
    RETURN QUERY SELECT FALSE, 0::BIGINT, COALESCE(v_new_balance, 0::BIGINT);
    RETURN;
  END IF;

  INSERT INTO users (user_id, balance, updated_at)
  VALUES (p_user_id, v_amount, NOW())
  ON CONFLICT (user_id)
  DO UPDATE SET
    balance = users.balance + EXCLUDED.balance,
    updated_at = NOW()
  RETURNING balance INTO v_new_balance;

  RETURN QUERY SELECT TRUE, v_amount, v_new_balance;
END;
$$;

-- B. Tambah Saldo Manual oleh Admin atau Auto-Refund (Atomic + Audit Log)
CREATE OR REPLACE FUNCTION admin_add_user_balance(
  p_user_id BIGINT,
  p_amount BIGINT,
  p_source TEXT,
  p_note TEXT,
  p_invoice TEXT
)
RETURNS TABLE(new_balance BIGINT)
LANGUAGE plpgsql
AS $$
DECLARE
  v_new_balance BIGINT;
BEGIN
  IF p_amount <= 0 THEN
    RAISE EXCEPTION 'Nominal saldo harus lebih dari 0';
  END IF;

  INSERT INTO users (user_id, balance, updated_at)
  VALUES (p_user_id, p_amount, NOW())
  ON CONFLICT (user_id)
  DO UPDATE SET
    balance = users.balance + EXCLUDED.balance,
    updated_at = NOW()
  RETURNING balance INTO v_new_balance;

  INSERT INTO topups (invoice, user_id, amount, total_amount, payment_id, source, note, status, paid_at)
  VALUES (p_invoice, p_user_id, p_amount, p_amount, NULL, p_source, p_note, 'PAID', NOW());

  RETURN QUERY SELECT v_new_balance;
END;
$$;

-- C. Potong Saldo User secara Atomic saat Beli Produk (Anti Saldo Minus)
CREATE OR REPLACE FUNCTION deduct_user_balance(
  p_user_id BIGINT,
  p_amount BIGINT
)
RETURNS TABLE(success BOOLEAN, new_balance BIGINT)
LANGUAGE plpgsql
AS $$
DECLARE
  v_new_balance BIGINT;
BEGIN
  IF p_amount <= 0 THEN
    SELECT balance INTO v_new_balance FROM users WHERE user_id = p_user_id;
    RETURN QUERY SELECT FALSE, COALESCE(v_new_balance, 0::BIGINT);
    RETURN;
  END IF;

  UPDATE users
  SET balance = balance - p_amount, updated_at = NOW()
  WHERE user_id = p_user_id AND balance >= p_amount
  RETURNING balance INTO v_new_balance;

  IF NOT FOUND THEN
    SELECT balance INTO v_new_balance FROM users WHERE user_id = p_user_id;
    RETURN QUERY SELECT FALSE, COALESCE(v_new_balance, 0::BIGINT);
    RETURN;
  END IF;

  RETURN QUERY SELECT TRUE, v_new_balance;
END;
$$;

-- D. Klaim Transaksi Lunas secara Atomic (Anti Dobel Kirim File .txt)
CREATE OR REPLACE FUNCTION claim_transaction_paid(
  p_trx_id BIGINT
)
RETURNS BOOLEAN
LANGUAGE plpgsql
AS $$
DECLARE
  v_id BIGINT;
BEGIN
  UPDATE transactions
  SET status = 'SELESAI', paid_at = NOW()
  WHERE id = p_trx_id AND status = 'MENUNGGU_PEMBAYARAN'
  RETURNING id INTO v_id;

  RETURN FOUND;
END;
$$;

-- E. Sinkronkan Jumlah Stok Produk AUTO_TXT dari product_stocks
CREATE OR REPLACE FUNCTION sync_product_stock(
  p_product_id BIGINT
)
RETURNS INTEGER
LANGUAGE plpgsql
AS $$
DECLARE
  v_count INTEGER;
BEGIN
  SELECT COUNT(*)::INTEGER INTO v_count
  FROM product_stocks
  WHERE product_id = p_product_id AND is_used = FALSE;

  UPDATE products
  SET stock = v_count
  WHERE id = p_product_id;

  RETURN v_count;
END;
$$;
