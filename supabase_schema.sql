-- ============================================================================
-- Splitwise P2P — Free Supabase Cloud Sync Schema
-- Run this entire script ONCE in your Supabase Dashboard -> SQL Editor -> New Query
-- ============================================================================

-- 1. Groups table
CREATE TABLE IF NOT EXISTS public.groups (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_hlc TEXT NOT NULL DEFAULT '',
  group_type TEXT NOT NULL DEFAULT 'other',
  icon TEXT NOT NULL DEFAULT '',
  trip_start TEXT NOT NULL DEFAULT '',
  trip_end TEXT NOT NULL DEFAULT ''
);

-- Safe migrations for existing Supabase databases
ALTER TABLE public.groups ADD COLUMN IF NOT EXISTS group_type TEXT NOT NULL DEFAULT 'other';
ALTER TABLE public.groups ADD COLUMN IF NOT EXISTS icon TEXT NOT NULL DEFAULT '';
ALTER TABLE public.groups ADD COLUMN IF NOT EXISTS trip_start TEXT NOT NULL DEFAULT '';
ALTER TABLE public.groups ADD COLUMN IF NOT EXISTS trip_end TEXT NOT NULL DEFAULT '';

-- 2. Members table
CREATE TABLE IF NOT EXISTS public.members (
  id TEXT PRIMARY KEY,
  group_id TEXT NOT NULL REFERENCES public.groups(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  device_id TEXT NOT NULL,
  joined_at TEXT NOT NULL,
  UNIQUE (group_id, device_id)
);

-- 3. Expenses table (supports single payer, multi-payer JSON, custom splits, soft deletes)
CREATE TABLE IF NOT EXISTS public.expenses (
  id TEXT PRIMARY KEY,
  group_id TEXT NOT NULL REFERENCES public.groups(id) ON DELETE CASCADE,
  description TEXT NOT NULL,
  amount DOUBLE PRECISION NOT NULL,
  paid_by TEXT NOT NULL,
  split_between TEXT NOT NULL,
  category TEXT DEFAULT 'General',
  date TEXT,
  created_by_device TEXT NOT NULL,
  hlc TEXT NOT NULL,
  deleted INTEGER NOT NULL DEFAULT 0,
  updated_hlc TEXT NOT NULL
);

-- 4. Chat Messages table (supports both Group Chat and 1-on-1 Direct Messages)
CREATE TABLE IF NOT EXISTS public.messages (
  id TEXT PRIMARY KEY,
  group_id TEXT NOT NULL,
  sender_device_id TEXT NOT NULL,
  sender_name TEXT NOT NULL,
  text TEXT NOT NULL,
  timestamp TEXT NOT NULL,
  hlc TEXT NOT NULL
);

-- 5. Cloud Presence table (live online status for 1-on-1 remote chat)
CREATE TABLE IF NOT EXISTS public.cloud_presence (
  device_id TEXT PRIMARY KEY,
  device_name TEXT NOT NULL,
  is_online BOOLEAN NOT NULL DEFAULT true,
  last_seen_at TEXT NOT NULL
);

-- 6. Member Removals table (tombstones for Leave Group & Remove Member across offline peers)
CREATE TABLE IF NOT EXISTS public.member_removals (
  id TEXT PRIMARY KEY,
  group_id TEXT NOT NULL,
  member_id TEXT NOT NULL,
  device_id TEXT NOT NULL,
  name TEXT NOT NULL DEFAULT '',
  removed_by TEXT NOT NULL,
  removed_at TEXT NOT NULL
);

-- Performance indexes for fast incremental HLC delta sync
CREATE INDEX IF NOT EXISTS idx_members_group_id ON public.members (group_id);
CREATE INDEX IF NOT EXISTS idx_member_removals_group_id ON public.member_removals (group_id);
CREATE INDEX IF NOT EXISTS idx_expenses_group_hlc ON public.expenses (group_id, updated_hlc);
CREATE INDEX IF NOT EXISTS idx_messages_group_hlc ON public.messages (group_id, hlc);
CREATE INDEX IF NOT EXISTS idx_messages_timestamp ON public.messages (group_id, timestamp);
CREATE INDEX IF NOT EXISTS idx_messages_timestamp_global ON public.messages (timestamp);
CREATE INDEX IF NOT EXISTS idx_presence_last_seen ON public.cloud_presence (last_seen_at);

-- Ensure anon/authenticated roles have schema & table privileges
GRANT USAGE ON SCHEMA public TO anon, authenticated;
GRANT ALL ON TABLE public.groups, public.members, public.expenses, public.messages, public.cloud_presence, public.member_removals TO anon, authenticated;

-- Enable Row Level Security with anon access for peer-to-peer group sync
ALTER TABLE public.groups ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.members ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.expenses ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.messages ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.cloud_presence ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.member_removals ENABLE ROW LEVEL SECURITY;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename = 'groups' AND policyname = 'Allow splitwise_p2p groups access') THEN
    CREATE POLICY "Allow splitwise_p2p groups access" ON public.groups FOR ALL TO anon, authenticated USING (true) WITH CHECK (true);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename = 'members' AND policyname = 'Allow splitwise_p2p members access') THEN
    CREATE POLICY "Allow splitwise_p2p members access" ON public.members FOR ALL TO anon, authenticated USING (true) WITH CHECK (true);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename = 'expenses' AND policyname = 'Allow splitwise_p2p expenses access') THEN
    CREATE POLICY "Allow splitwise_p2p expenses access" ON public.expenses FOR ALL TO anon, authenticated USING (true) WITH CHECK (true);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename = 'messages' AND policyname = 'Allow splitwise_p2p messages access') THEN
    CREATE POLICY "Allow splitwise_p2p messages access" ON public.messages FOR ALL TO anon, authenticated USING (true) WITH CHECK (true);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename = 'cloud_presence' AND policyname = 'Allow splitwise_p2p presence access') THEN
    CREATE POLICY "Allow splitwise_p2p presence access" ON public.cloud_presence FOR ALL TO anon, authenticated USING (true) WITH CHECK (true);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename = 'member_removals' AND policyname = 'Allow splitwise_p2p member_removals access') THEN
    CREATE POLICY "Allow splitwise_p2p member_removals access" ON public.member_removals FOR ALL TO anon, authenticated USING (true) WITH CHECK (true);
  END IF;
END $$;

-- Enable Supabase Realtime so remote group members get live updates
ALTER TABLE public.groups REPLICA IDENTITY FULL;
ALTER TABLE public.members REPLICA IDENTITY FULL;
ALTER TABLE public.expenses REPLICA IDENTITY FULL;
ALTER TABLE public.messages REPLICA IDENTITY FULL;
ALTER TABLE public.cloud_presence REPLICA IDENTITY FULL;
ALTER TABLE public.member_removals REPLICA IDENTITY FULL;

DO $$
BEGIN
  BEGIN
    ALTER PUBLICATION supabase_realtime ADD TABLE public.groups;
  EXCEPTION WHEN duplicate_object THEN NULL;
  END;
  BEGIN
    ALTER PUBLICATION supabase_realtime ADD TABLE public.members;
  EXCEPTION WHEN duplicate_object THEN NULL;
  END;
  BEGIN
    ALTER PUBLICATION supabase_realtime ADD TABLE public.expenses;
  EXCEPTION WHEN duplicate_object THEN NULL;
  END;
  BEGIN
    ALTER PUBLICATION supabase_realtime ADD TABLE public.messages;
  EXCEPTION WHEN duplicate_object THEN NULL;
  END;
  BEGIN
    ALTER PUBLICATION supabase_realtime ADD TABLE public.cloud_presence;
  EXCEPTION WHEN duplicate_object THEN NULL;
  END;
  BEGIN
    ALTER PUBLICATION supabase_realtime ADD TABLE public.member_removals;
  EXCEPTION WHEN duplicate_object THEN NULL;
  END;
END $$;

-- Automatically prune chat messages older than 30 days on every insert batch
-- so the free Supabase database never fills up (runs once per statement using index).
CREATE OR REPLACE FUNCTION public.cleanup_old_messages()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  DELETE FROM public.messages
  WHERE timestamp < to_char((now() AT TIME ZONE 'UTC') - interval '30 days', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"');
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS trg_cleanup_old_messages ON public.messages;
CREATE TRIGGER trg_cleanup_old_messages
  AFTER INSERT ON public.messages
  FOR EACH STATEMENT
  EXECUTE FUNCTION public.cleanup_old_messages();

-- Immediate one-time cleanup of any messages older than 30 days
DELETE FROM public.messages
WHERE timestamp < to_char((now() AT TIME ZONE 'UTC') - interval '30 days', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"');
