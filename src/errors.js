// One error type for every "expected" failure. The HTTP error handler turns it into a JSON response.
class HttpError extends Error {
  constructor(status, message, code, details, headers) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
    this.headers = headers;
  }
}

module.exports = { HttpError };
