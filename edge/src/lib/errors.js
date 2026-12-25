// Errors that map to a specific HTTP status; handleRequest turns err.status into the response status.

// Deployment mistakes: missing/weak secrets, unknown env, misconfigured IMS client.
export class ConfigError extends Error {
  constructor(message) {
    super(message);
    this.status = 503;
  }
}

// A dependency (e.g. IMS) is down or rate-limiting us. Not the user's fault, so no login redirect.
export class UnavailableError extends Error {
  constructor(message) {
    super(message);
    this.status = 503;
  }
}
