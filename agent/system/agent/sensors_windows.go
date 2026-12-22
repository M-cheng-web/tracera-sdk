//go:build windows

package agent

import (
	"context"

	"github.com/shirou/gopsutil/v4/sensors"
)

// getSensorTemps is a variable so tests can replace the platform sensor collector.
var getSensorTemps = getWindowsSensorTemps

func getWindowsSensorTemps(ctx context.Context) ([]sensors.TemperatureStat, error) {
	return sensors.TemperaturesWithContext(ctx)
}
