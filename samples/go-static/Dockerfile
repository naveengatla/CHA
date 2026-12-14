# A typical single-stage Dockerfile, before CHA.
FROM golang:1.23
WORKDIR /src
COPY . .
RUN go build -o /src/server .
EXPOSE 8080
ENTRYPOINT ["/src/server"]
