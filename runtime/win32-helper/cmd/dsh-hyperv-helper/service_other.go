//go:build !windows

package main

func runAsWindowsService(run func(stop <-chan struct{})) error {
	stop := make(chan struct{})
	run(stop)
	return nil
}
