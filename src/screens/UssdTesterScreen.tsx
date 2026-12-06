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
// It plays the part of a phone dialling the SACCO's USSD code and talks to
// the local USSD demo started on the computer running Expo with
//   npm --prefix loan_management_system/functions run demo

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
// so the demo relay is on the same address, port 5055.
function defaultServer() {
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
    throw new Error(`Could not reach ${url}. Is "npm run demo" running, and is this phone on the same Wi-Fi as the computer?`);
  } finally {
    clearTimeout(timer);
  }
}

export default function UssdTesterScreen({ navigation }: { navigation: any }) {
  const [server, setServer] = useState(defaultServer);
  const [phone, setPhone] = useState('+256712345678');
  const [demoPhones, setDemoPhones] = useState<string[]>([]);
  const [connection, setConnection] = useState('Checking connection…');
  const [session, setSession] = useState<Session | null>(null);
  const [screen, setScreen] = useState('');
  const [ended, setEnded] = useState(false);
  const [reply, setReply] = useState('');
  const [turns, setTurns] = useState<Turn[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [sacco, setSacco] = useState<SaccoView | null>(null);
  const [saccoBusy, setSaccoBusy] = useState(false);

  const checkConnection = useCallback(async () => {
    setConnection('Checking connection…');
    try {
      const res = await call(`${server}/health`);
      const body = await res.json();
      setDemoPhones(body.members || []);
      setConnection('Connected to the USSD demo on your computer.');
    } catch (e) {
      setConnection(e instanceof Error ? e.message : 'Not connected.');
    }
  }, [server]);

  useEffect(() => {
    checkConnection();
  }, [checkConnection]);

  // Africa's Talking sends every answer so far, joined with "*".
  const send = async (current: Session, you?: string) => {
    setBusy(true);
    setError('');
    try {
      const res = await call(`${server}/ussd`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          sessionId: current.id,
          serviceCode: SERVICE_CODE,
          phoneNumber: phone,
          text: current.inputs.join('*'),
        }),
      });
      const text = (await res.text()).trim();
      const isEnd = !text.startsWith('CON ');
      const shown = text.replace(/^(CON|END) /, '');
      setSession(current);
      setScreen(res.ok ? shown : `Server error ${res.status}: ${shown}`);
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
      <SoftBox>
        <Text style={styles.label}>Developer tool</Text>
        <Text style={styles.small}>
          Acts like a phone dialling {SERVICE_CODE}. Answers come from the real USSD code running in the Firebase
          emulators on your computer, with demo data only.
        </Text>
        <Text style={[styles.small, { color: connection.startsWith('Connected') ? colors.success : colors.danger }]}>
          {connection}
        </Text>
      </SoftBox>

      <Field label="Phone number dialling" value={phone} onChangeText={setPhone} keyboardType="phone-pad" />
      {demoPhones.length ? (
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
                keyboardType="number-pad"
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
      </View>

      <Field
        label="Demo server"
        value={server}
        onChangeText={setServer}
        onEndEditing={checkConnection}
        autoCapitalize="none"
        autoCorrect={false}
        placeholder={`http://192.168.x.x:${RELAY_PORT}`}
      />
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
