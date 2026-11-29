/** #5508: registered redirect addresses that are, and are not, loopback (shared by the render and helper pins). */
export const LOOPBACK = [
  'http://localhost:64061/callback', // the issue's screenshot (Claude Code's MCP client shape)
  'http://127.0.0.1:8765/callback', // the hadron CLI's loopback listener
  'http://127.10.0.1:9000/cb',
  'http://[::1]:7000/callback',
  'http://LOCALHOST:5000/callback',
  'http://localhost/callback',
];
export const NOT_LOOPBACK = [
  'https://client.example/callback',
  'http://localhost.evil.example/callback',
  'http://127.0.0.1.nip.io/callback',
  'http://sub.localhost:5000/callback',
  'com.example.app://callback',
  'myapp://localhost/callback',
  'cursor://anysphere.cursor-retrieval/oauth/callback',
  'http://128.0.0.1/callback',
  'not a url',
];
