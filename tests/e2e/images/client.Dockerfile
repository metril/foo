# The client side: the headless Foo client's ssh, and the test driver.
FROM debian:trixie-slim
RUN apt-get update && apt-get install -y --no-install-recommends \
    openssh-client python3 python3-pytest iptables libcurl4t64 libxml2 && rm -rf /var/lib/apt/lists/*
