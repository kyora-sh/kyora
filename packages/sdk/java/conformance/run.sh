#!/bin/sh
# runs the adapter from source against the built SDK: ./mvnw package dependency:copy-dependencies
cd "$(dirname "$0")/.." && exec java -cp "target/classes:target/dependency/*" conformance/Adapter.java
