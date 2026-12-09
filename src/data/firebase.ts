// Firebase for the member app: the same project as the admin portal.
// These web settings are public by design (they are in every Firebase web and
// mobile app); members' data is protected by firestore.rules, which let a
// signed-in member read only their own records.
import AsyncStorage from '@react-native-async-storage/async-storage';
import { getApp, getApps, initializeApp } from 'firebase/app';
import * as FirebaseAuth from 'firebase/auth';
import { Auth, getAuth, initializeAuth, Persistence } from 'firebase/auth';
import { getFirestore } from 'firebase/firestore';

// On a phone, Metro loads Firebase Auth's React Native build, which has
// getReactNativePersistence (keeps members signed in between launches). The
// published type files leave it out, so it is read through this cast.
const { getReactNativePersistence } = FirebaseAuth as unknown as {
  getReactNativePersistence: (storage: typeof AsyncStorage) => Persistence;
};

const firebaseConfig = {
  apiKey: 'AIzaSyDcSNR2AFYtL0cFzi1RUUCez2fUXpg3RAQ',
  authDomain: 'wallet-application-1bd18.firebaseapp.com',
  projectId: 'wallet-application-1bd18',
  storageBucket: 'wallet-application-1bd18.firebasestorage.app',
  messagingSenderId: '538319305925',
  appId: '1:538319305925:web:bf5678f63ce5f33b83c4ac',
};

const firstLoad = getApps().length === 0;
export const app = firstLoad ? initializeApp(firebaseConfig) : getApp();

function createAuth(): Auth {
  if (!firstLoad) return getAuth(app);
  return initializeAuth(app, { persistence: getReactNativePersistence(AsyncStorage) });
}

export const auth = createAuth();
export const db = getFirestore(app);
