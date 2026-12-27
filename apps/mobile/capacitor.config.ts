import type { CapacitorConfig } from '@capacitor/cli';

const config: CapacitorConfig = {
  appId: 'io.github.nunupull.cure',
  appName: 'Cure',
  webDir: 'dist',
  backgroundColor: '#f8f5ef',
  android: {
    allowMixedContent: true,
    backgroundColor: '#f8f5ef'
  },
  server: {
    androidScheme: 'https',
    cleartext: true
  },
  plugins: {
    StatusBar: {
      overlaysWebView: false,
      backgroundColor: '#f8f5ef',
      style: 'LIGHT'
    }
  }
};

export default config;
