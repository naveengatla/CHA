import test from 'node:test';
import assert from 'node:assert/strict';
import { distroOf } from './distro';

test('distroOf: Debian bases patch with apt and add a useradd -l user 10001', () => {
  const d = distroOf('node:22');
  assert.equal(d.family, 'debian');
  assert.equal(d.update, 'RUN apt-get update && apt-get -y upgrade && rm -rf /var/lib/apt/lists/*');
  assert.equal(d.addUser, 'RUN useradd -l --uid 10001 --no-create-home --shell /usr/sbin/nologin app');
});

test('distroOf: Ubuntu 24.04 never reuses UID 1000 (the image has an ubuntu user there)', () => {
  const d = distroOf('ubuntu:24.04');
  assert.equal(d.family, 'ubuntu');
  assert.match(d.addUser!, /--uid 10001\b/);
  assert.doesNotMatch(d.addUser!, /\b1000\b/);
});

test('distroOf: Alpine uses apk and BusyBox adduser, musl', () => {
  const d = distroOf('python:3.12-alpine');
  assert.equal(d.family, 'alpine');
  assert.equal(d.update, 'RUN apk upgrade --no-cache');
  assert.equal(d.libc, 'musl');
  assert.equal(d.addUser, 'RUN addgroup -S -g 10001 app && adduser -S -D -H -u 10001 -G app app');
});

test('distroOf: UBI standard, minimal and micro', () => {
  assert.equal(distroOf('registry.access.redhat.com/ubi9/ubi').update, 'RUN dnf -y upgrade && dnf clean all');
  const min = distroOf('registry.access.redhat.com/ubi9/ubi-minimal');
  assert.equal(min.family, 'ubi-minimal');
  assert.equal(min.update, 'RUN microdnf -y upgrade && microdnf clean all');
  assert.equal(min.addUser, null);
  const micro = distroOf('registry.access.redhat.com/ubi9/ubi-micro');
  assert.equal(micro.family, 'ubi-micro');
  assert.equal(micro.update, null);
  assert.equal(micro.hasShell, false);
});

test('distroOf: Amazon Linux 2023 (standard and minimal) has dnf but no useradd and no find', () => {
  for (const b of ['amazonlinux:2023', 'public.ecr.aws/amazonlinux/amazonlinux:2023-minimal']) {
    const d = distroOf(b);
    assert.equal(d.update, 'RUN dnf -y upgrade && dnf clean all', b);
    assert.equal(d.addUser, null, b);
    assert.equal(d.hasFind, false, b);
  }
  assert.equal(distroOf('amazonlinux:2023').family, 'al2023');
  assert.equal(distroOf('public.ecr.aws/amazonlinux/amazonlinux:2023-minimal').family, 'al2023-minimal');
});

test('distroOf: distroless, DHI and scratch have no shell', () => {
  for (const b of ['gcr.io/distroless/static-debian13:nonroot', 'dhi.io/node:22', 'scratch']) {
    const d = distroOf(b);
    assert.equal(d.family, 'none', b);
    assert.equal(d.hasShell, false, b);
  }
});

test('distroOf: wolfi-base has apk; the Chainguard runtime has no shell', () => {
  assert.equal(distroOf('cgr.dev/chainguard/wolfi-base').family, 'wolfi-dev');
  assert.equal(distroOf('cgr.dev/chainguard/node:latest').family, 'none');
});

test('distroOf: language images that start non-root (Chainguard -dev, Red Hat ubi9/python-311) get no OS update', () => {
  for (const b of ['cgr.dev/chainguard/node:latest-dev', 'registry.access.redhat.com/ubi9/python-311', 'registry.access.redhat.com/ubi9/nodejs-20-minimal']) {
    const d = distroOf(b);
    assert.equal(d.family, 'unknown', b);
    assert.equal(d.update, null, b);
  }
});

test('distroOf: busybox is unknown and gets no OS patch step', () => {
  const d = distroOf('busybox:1');
  assert.equal(d.family, 'unknown');
  assert.equal(d.update, null);
});

test('distroOf: Microsoft .NET images are Debian (Ubuntu from 10 or -noble), Alpine with -alpine, no shell when chiseled', () => {
  for (const b of ['mcr.microsoft.com/dotnet/runtime:8.0', 'mcr.microsoft.com/dotnet/aspnet:6.0', 'mcr.microsoft.com/dotnet/sdk:9.0', 'mcr.microsoft.com/dotnet/runtime-deps:8.0-bookworm-slim']) {
    const d = distroOf(b);
    assert.equal(d.family, 'debian', b);
    assert.match(d.update!, /apt-get -y upgrade/);
    assert.match(d.addUser!, /useradd/);
  }
  assert.equal(distroOf('mcr.microsoft.com/dotnet/aspnet:10.0').family, 'ubuntu');
  assert.equal(distroOf('mcr.microsoft.com/dotnet/aspnet:8.0-noble').family, 'ubuntu');
  assert.equal(distroOf('mcr.microsoft.com/dotnet/runtime:8.0-alpine').family, 'alpine');
  assert.equal(distroOf('mcr.microsoft.com/dotnet/aspnet:8.0-noble-chiseled').family, 'none');
  assert.equal(distroOf('mcr.microsoft.com/dotnet/runtime:8.0-noble-chiseled-extra').family, 'none');
  for (const b of ['mcr.microsoft.com/dotnet/aspnet:8.0-azurelinux3.0', 'mcr.microsoft.com/dotnet/runtime:8.0-cbl-mariner2.0', 'mcr.microsoft.com/dotnet/aspnet:8.0-nanoserver-ltsc2022', 'mcr.microsoft.com/dotnet/sdk:8.0-windowsservercore-ltsc2022']) {
    const d = distroOf(b);
    assert.equal(d.family, 'unknown', b);
    assert.equal(d.update, null, b);
    assert.equal(d.addUser, null, b);
  }
});
