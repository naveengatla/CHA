from flask import Flask

app = Flask(__name__)


@app.get("/")
def index():
    return "hello from the CHA python-web sample\n"


@app.get("/healthz")
def healthz():
    return "ok"


if __name__ == "__main__":
    app.run(host="0.0.0.0", port=5000)
