import React, { useCallback, useEffect, useState } from 'react';
import { Pressable, StyleSheet, Text, TextInput, View } from 'react-native';
import Constants from 'expo-constants';
import AppHeader from '../components/AppHeader';
import Button from '../components/Button';
import Field from '../components/Field';
import Screen from '../components/Screen';
import { Card, SoftBox } from '../components/Card';
import { colors, radius, type } from '../theme/theme';

// Developer tool, only reachable in development builds such as Expo Go.
// It plays the part of a phone dialling the SACCO's USSD code.
// - Live: the real USSD service and real member data. Needs the webhook key
//   (the ?key= part of the Africa's Talking callback URL); it is kept in
//   memory only.
// - Laptop demo: demo data on the computer running Expo, started with
//   npm --prefix loan_management_system/functions run demo

type Mode = 'live' | 'demo';

const LIVE_URL = 'https://imara-ussd.vercel.app/api/ussd';
const RELAY_PORT = 5055;
const SERVICE_CODE = '*123#';
const TIMEOUT_MS = 20000;

type Session = { id: string; inputs: string[] };
type Turn = { you?: string; ussd: string };
type SaccoView = {
  members: { name: string; phone: string; loanLimit: number; pinSet: boolean }[];
  records: { id: string; kind: string; member: string; amount: number; status: string; detail: string }[];
};

// Expo Go loads the app from the computer at hostUri ("192.168.x.x:8081"),
// so the laptop demo relay is on the same address, port 5055.
function defaultDemoServer() {
  const hostUri = Constants.expoConfig?.hostUri || Constants.expoGoConfig?.debuggerHost || '';
  const host = hostUri.split(':')[0];
  return host ? `http://${host}:${RELAY_PORT}` : '';
}

async function call(url: string, init?: RequestInit) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } catch {
    throw new Error('Could not reach the USSD service. Check the phone has internet (or, for the laptop demo, the same Wi-Fi).');
  } finally {
    clearTimeout(timer);
  }
}

export default function UssdTesterScreen({ navigation }: { navigation: any }) {
  const [mode, setMode] = useState<Mode>('live');
  const [key, setKey] = useState('');
  const [server, setServer] = useState(defaultDemoServer);
  const [phone, setPhone] = useState('+256');
  const [demoPhones, setDemoPhones] = useState<string[]>([]);
  const [connection, setConnection] = useState('');
  const [session, setSession] = useState<Session | null>(null);
  const [screen, setScreen] = useState('');
  const [ended, setEnded] = useState(false);
  const [reply, setReply] = useState('');
  const [turns, setTurns] = useState<Turn[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [sacco, setSacco] = useState<SaccoView | null>(null);
  const [saccoBusy, setSaccoBusy] = useState(false);

  const ussdUrl = mode === 'live' ? `${LIVE_URL}?key=${encodeURIComponent(key.trim())}` : `${server}/ussd`;

  const checkConnection = useCallback(async () => {
    setConnection('Checking connection…');
    try {
      if (mode === 'live') {
        if (!key.trim()) {
          setConnection('Paste the webhook key to use the live service.');
          return;
        }
        // An empty request is refused with 403 when the key is wrong.
        const res = await call(`${LIVE_URL}?key=${encodeURIComponent(key.trim())}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ sessionId: 'key-check', phoneNumber: '', text: '' }),
        });
        setConnection(res.status === 403 ? 'Wrong webhook key.' : 'Connected to the live USSD service.');
        return;
      }
      const res = await call(`${server}/health`);
      const body = await res.json();
      setDemoPhones(body.members || []);
      setConnection('Connected to the laptop demo.');
    } catch (e) {
      setConnection(e instanceof Error ? e.message : 'Not connected.');
    }
  }, [mode, key, server]);

  useEffect(() => {
    checkConnection();
    // Only when the mode changes; the key and address are checked when edited.
  }, [mode]);

  const switchMode = (next: Mode) => {
    setMode(next);
    setSession(null);
    setScreen('');
    setTurns([]);
    setSacco(null);
    setError('');
    setPhone(next === 'demo' ? '+256712345678' : '+256');
  };

  // Africa's Talking sends every answer so far, joined with "*".
  const send = async (current: Session, you?: string) => {
    setBusy(true);
    setError('');
    try {
      const res = await call(ussdUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          sessionId: current.id,
          serviceCode: SERVICE_CODE,
          phoneNumber: phone.trim(),
          text: current.inputs.join('*'),
        }),
      });
      const text = (await res.text()).trim();
      const isEnd = !text.startsWith('CON ');
      const shown = text.replace(/^(CON|END) /, '');
      setSession(current);
      setScreen(res.ok ? shown : `Error ${res.status}: ${shown}`);
      setEnded(isEnd);
      setTurns((t) => [...t, { you, ussd: text }]);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Request failed.');
    } finally {
      setBusy(false);
      setReply('');
    }
  };

  const dial = () => {
    if (mode === 'live' && !key.trim()) {
      setError('Paste the webhook key first.');
      return;
    }
    setTurns([]);
    send({ id: `expo-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`, inputs: [] });
  };

  const answer = () => {
    if (!session || !reply.trim()) return;
    send({ ...session, inputs: [...session.inputs, reply.trim()] }, reply.trim());
  };

  const close = () => {
    setSession(null);
    setScreen('');
    setEnded(false);
  };

  const saccoCall = async (path: string, method = 'GET') => {
    setSaccoBusy(true);
    setError('');
    try {
      if (method === 'POST') await call(`${server}${path}`, { method });
      const res = await call(`${server}/records`);
      setSacco(await res.json());
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Request failed.');
    } finally {
      setSaccoBusy(false);
    }
  };

  return (
    <Screen header={<AppHeader title="Test USSD" onBack={() => navigation.goBack()} />}>
      <View style={styles.row}>
        {(['live', 'demo'] as Mode[]).map((m) => (
          <Pressable key={m} onPress={() => switchMode(m)} style={[styles.chip, styles.modeChip, mode === m && styles.chipOn]}>
            <Text style={[styles.caption, mode === m && { color: colors.onDark }]}>{m === 'live' ? 'Live service' : 'Laptop demo'}</Text>
          </Pressable>
        ))}
      </View>

      <SoftBox>
        <Text style={styles.label}>Developer tool</Text>
        <Text style={styles.small}>
          {mode === 'live'
            ? 'Acts like a phone dialling the SACCO code, using the real USSD service and real member data. Loans and deposit reports you make here are real requests in the admin portal.'
            : 'Uses demo data on your computer. Start it with "npm --prefix loan_management_system/functions run demo"; this phone must be on the same Wi-Fi.'}
        </Text>
        {connection ? (
          <Text style={[styles.small, { color: connection.startsWith('Connected') ? colors.success : colors.danger }]}>
            {connection}
          </Text>
        ) : null}
      </SoftBox>

      {mode === 'live' ? (
        <Field
          label="Webhook key (the part after ?key= in the callback URL)"
          value={key}
          onChangeText={setKey}
          onEndEditing={checkConnection}
          secureTextEntry
          autoCapitalize="none"
          autoCorrect={false}
          placeholder="Paste the key"
        />
      ) : null}

      <Field
        label="Phone number dialling (a member's number)"
        value={phone}
        onChangeText={setPhone}
        keyboardType="phone-pad"
        placeholder="+2567XXXXXXXX"
      />
      {mode === 'demo' && demoPhones.length ? (
        <View style={styles.chips}>
          {[...demoPhones, '+256700000001'].map((p) => (
            <Pressable key={p} onPress={() => setPhone(p)} style={[styles.chip, p === phone && styles.chipOn]}>
              <Text style={[styles.caption, p === phone && { color: colors.onDark }]}>
                {demoPhones.includes(p) ? p : 'Unregistered'}
              </Text>
            </Pressable>
          ))}
        </View>
      ) : null}

      {session ? (
        <Card style={styles.dialog}>
          <Text style={styles.ussd}>{screen}</Text>
          {ended ? (
            <Button title="OK" variant="outline" onPress={close} />
          ) : (
            <>
              <TextInput
                value={reply}
                onChangeText={setReply}
                style={styles.input}
                autoCapitalize="characters"
                autoCorrect={false}
                placeholder="Reply"
                placeholderTextColor={colors.muted}
                autoFocus
                onSubmitEditing={answer}
              />
              <View style={styles.row}>
                <View style={{ flex: 1 }}>
                  <Button title="Cancel" variant="outline" onPress={close} />
                </View>
                <View style={{ flex: 1 }}>
                  <Button title="Send" onPress={answer} loading={busy} />
                </View>
              </View>
            </>
          )}
        </Card>
      ) : (
        <Button title={`Dial ${SERVICE_CODE}`} onPress={dial} loading={busy} />
      )}

      {error ? <Text style={styles.error}>{error}</Text> : null}

      {turns.length ? (
        <View style={{ gap: 8 }}>
          <Text style={styles.section}>This session</Text>
          {turns.map((t, i) => (
            <View key={i} style={{ gap: 4 }}>
              <Text style={styles.small}>{t.you === undefined ? `You dialled ${SERVICE_CODE}` : `You sent: ${t.you}`}</Text>
              <Text style={styles.mono}>{t.ussd}</Text>
            </View>
          ))}
        </View>
      ) : null}

      {mode === 'live' ? (
        <SoftBox>
          <Text style={styles.small}>
            Approve loans and confirm reported deposits in the admin portal: wallet-application-1bd18.web.app
          </Text>
        </SoftBox>
      ) : (
        <View style={{ gap: 10 }}>
          <Text style={styles.section}>What the SACCO sees</Text>
          <View style={styles.row}>
            <View style={{ flex: 1 }}>
              <Button title="Refresh" variant="outline" onPress={() => saccoCall('/records')} loading={saccoBusy} />
            </View>
            <View style={{ flex: 1 }}>
              <Button title="Approve all" variant="outline" onPress={() => saccoCall('/approve', 'POST')} />
            </View>
          </View>
          {sacco ? (
            <Card style={{ padding: 14, gap: 8 }}>
              {sacco.members.map((m) => (
                <Text key={m.phone} style={styles.small}>
                  {m.name} ({m.phone}): limit UGX {m.loanLimit}, PIN {m.pinSet ? 'set' : 'not set yet'}
                </Text>
              ))}
              <View style={styles.divider} />
              {sacco.records.length ? (
                sacco.records.map((r) => (
                  <Text key={r.id} style={styles.small}>
                    {r.kind === 'loan' ? 'Loan' : 'Deposit'}: {r.member}, UGX {r.amount}, {r.status} ({r.detail})
                  </Text>
                ))
              ) : (
                <Text style={styles.small}>No loans or deposits from USSD yet.</Text>
              )}
            </Card>
          ) : null}
          <Button title="Reset demo data" variant="outline" danger onPress={() => saccoCall('/reset', 'POST')} />
          <Field
            label="Laptop demo address"
            value={server}
            onChangeText={setServer}
            onEndEditing={checkConnection}
            autoCapitalize="none"
            autoCorrect={false}
            placeholder={`http://192.168.x.x:${RELAY_PORT}`}
          />
        </View>
      )}
    </Screen>
  );
}

const styles = StyleSheet.create({
  label: { ...type.label, color: colors.ink },
  small: { ...type.small, color: colors.muted },
  caption: { ...type.caption, color: colors.ink },
  section: { ...type.section, color: colors.ink },
  error: { ...type.body, color: colors.danger },
  chips: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  chip: {
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: radius.chip,
    borderWidth: 1,
    borderColor: colors.line,
    backgroundColor: colors.surface,
  },
  modeChip: { flex: 1, alignItems: 'center' },
  chipOn: { backgroundColor: colors.primary, borderColor: colors.primary },
  dialog: { padding: 18, gap: 14 },
  ussd: { ...type.body, fontSize: 15, lineHeight: 22, color: colors.ink },
  mono: {
    ...type.small,
    color: colors.ink,
    backgroundColor: colors.soft,
    borderRadius: radius.input,
    padding: 10,
  },
  input: {
    height: 48,
    borderBottomWidth: 2,
    borderColor: colors.primary,
    ...type.body,
    fontSize: 16,
    color: colors.ink,
  },
  row: { flexDirection: 'row', gap: 10 },
  divider: { height: 1, backgroundColor: colors.line },
});
